terraform {
  required_version = "= 1.13.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= 5.100.0"
    }
  }
}

variable "project" { type = string }
variable "region" { type = string }
variable "account" { type = string }
locals { name = "${var.project}-dev" }

# Exclusivo de una proyección local. No usar para aplicar cambios.
provider "aws" {
  region                      = var.region
  access_key                  = "offline"
  secret_key                  = "offline"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true
  default_tags {
    tags = { Project = var.project, Environment = "dev", ManagedBy = "NAC" }
  }
}
