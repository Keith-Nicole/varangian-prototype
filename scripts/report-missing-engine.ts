import { MISSING_FROM_ENGINE, ENGINE_CONTRACT_DIFFS } from '../src/replay/contractCheck';
import { getMissingFromEngineSummary } from '../src/replay/replaySource';

// Standalone report for sharing with the Cost Engine owner.
console.log(getMissingFromEngineSummary());
console.log('');
console.log('Contract diff source (contractCheck.ts):');
console.log(`- hostBannerMissing: ${ENGINE_CONTRACT_DIFFS.hostBannerMissing.join(', ')}`);
console.log(`- pricingMetaMissing: ${ENGINE_CONTRACT_DIFFS.pricingMetaMissing.join(', ')}`);
console.log(`- environmentalMissing: ${ENGINE_CONTRACT_DIFFS.environmentalMissing.join(', ')}`);
console.log(`- systemOverheadMissing: ${ENGINE_CONTRACT_DIFFS.systemOverheadMissing.join(', ')}`);
console.log(`- activePolicyShape: ${ENGINE_CONTRACT_DIFFS.activePolicyShape}`);
console.log('');
console.log(`Total missing fields: ${MISSING_FROM_ENGINE.length}`);
