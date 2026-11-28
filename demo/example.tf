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
