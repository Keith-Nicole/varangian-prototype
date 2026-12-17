# Put a marker comment above a line to get live cost and carbon inline.
# Format:  @varangian <cgroup slice>   (slices are shown in the Varangian sidebar)

# @varangian system.slice/postgresql.service
resource "aws_instance" "db" {
  instance_type = "c5.2xlarge"
}

# @varangian system.slice/batch-worker.service
resource "aws_instance" "worker" {
  instance_type = "c5.2xlarge"
}

# @varangian system.slice/api-gateway.service
resource "aws_lb" "gateway" {}

# @varangian system.slice/containerd.service
resource "kubernetes_deployment" "containerd_workload" {
  metadata { name = "containerd-workload" }
}

# @varangian system.slice/docker-b9350b71dcd674702d926609ddd6791ddaf368ef3acaae71a740ac231e4abf40.scope
resource "docker_container" "sample" {
  name  = "sample"
  image = "busybox:latest"
}
