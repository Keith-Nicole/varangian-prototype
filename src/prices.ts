// Mock of the AWS Price List bulk JSON endpoints. Same URL shapes and file structure as the real ones.
// Swap mockFetch for a real fetch (and filter the huge EC2 offer file) when going live.
import fs = require('fs');
import path = require('path');
import cfg = require('./config');
import type { HostProfile, HostRate, PriceRates } from './estimator';

const HOST = 'https://pricing.us-east-1.amazonaws.com';
const DIR = path.join(__dirname, '..', '..', 'fixtures', 'prices');

interface PriceIndex {
  offers: {
    AmazonEC2: {
      currentRegionIndexUrl: string;
    };
  };
}

interface RegionIndex {
  regions: Record<string, { currentVersionUrl: string }>;
}

interface PriceProduct {
  sku: string;
  productFamily: string;
  attributes: Record<string, string>;
}

interface PriceTerm {
  priceDimensions: Record<string, { pricePerUnit: { USD: string } }>;
}

interface Ec2Offer {
  products: Record<string, PriceProduct>;
  terms: {
    OnDemand: Record<string, Record<string, PriceTerm>>;
  };
}

type FetchJson = (url: string) => Promise<unknown>;

async function mockFetch(url: string): Promise<unknown> {
  const p = new URL(url).pathname;
  let file: string;
  if (p.endsWith('/aws/index.json')) file = 'index.json';                    // offer index
  else if (p.endsWith('/region_index.json')) file = 'region_index.json';    // region index
  else if (p.includes('/AmazonEC2/')) file = 'ec2.json';                    // regional offer file
  else throw new Error('No mock for ' + url);
  // JSON boundary: fixture files mirror the real bulk price-list shape.
  return JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8')) as unknown;
}

function usd(json: Ec2Offer, sku: string): number {
  const term = Object.values(json.terms.OnDemand[sku])[0];
  return +Object.values(term.priceDimensions)[0].pricePerUnit.USD;
}
function find(json: Ec2Offer, pred: (p: PriceProduct) => boolean): PriceProduct | undefined {
  return Object.values(json.products).find(pred);
}

export async function loadRates(
  profile: HostProfile,
  fetchJson: FetchJson = mockFetch
): Promise<{ rate: HostRate; rates: PriceRates }> {
  const { type, region } = profile.instance;
  // JSON boundaries: mockFetch/real fetch return the published price-list JSON shape.
  const idx = await fetchJson(HOST + '/offers/v1.0/aws/index.json') as PriceIndex;
  const reg = await fetchJson(HOST + idx.offers.AmazonEC2.currentRegionIndexUrl) as RegionIndex;
  if (!reg.regions[region]) throw new Error('Region not in price list: ' + region);
  const offer = await fetchJson(HOST + reg.regions[region].currentVersionUrl) as Ec2Offer;

  const inst = find(offer, p => p.productFamily === 'Compute Instance' && p.attributes.instanceType === type);
  if (!inst) throw new Error('Instance type not in price list: ' + type);
  const gp3 = find(offer, p => p.productFamily === 'Storage' && p.attributes.volumeApiName === 'gp3');
  const out = find(offer, p => p.productFamily === 'Data Transfer' && p.attributes.transferType === 'AWS Outbound');
  const az = find(offer, p => p.productFamily === 'Data Transfer' && p.attributes.transferType === 'IntraRegion');
  if (!gp3 || !out || !az) throw new Error('Missing storage or transfer SKUs in price list for ' + region);

  return {
    rate: { usdHr: usd(offer, inst.sku), vcpu: +inst.attributes.vcpu, gib: parseFloat(inst.attributes.memory) },
    rates: {
      ebsHr: usd(offer, gp3.sku) * cfg.volumeGiB / 730,   // $/GB-month x size / hours per month
      egressGb: usd(offer, out.sku),
      crossAzGb: usd(offer, az.sku)
    }
  };
}

export { mockFetch };
