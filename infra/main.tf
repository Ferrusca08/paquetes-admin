# =============================================================================
# UrbantIA — Root Module
# =============================================================================
# Orchestrates all infrastructure modules for the UrbantIA application.
# Usage:
#   terraform init
#   terraform plan -var-file=environments/dev.tfvars
#   terraform apply -var-file=environments/dev.tfvars
# =============================================================================

# -----------------------------------------------------------------------------
# Terraform Configuration
# -----------------------------------------------------------------------------
terraform {
  required_version = ">= 1.5.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }

  backend "s3" {
    bucket         = "urbantia-terraform-state-903253747417"
    key            = "dev/terraform.tfstate"
    region         = "us-east-2"
    dynamodb_table = "urbantia-terraform-locks"
    encrypt        = true
  }
}

# -----------------------------------------------------------------------------
# Provider
# -----------------------------------------------------------------------------
provider "aws" {
  region = var.aws_region

  default_tags {
    tags = merge(var.tags, {
      Project     = var.project
      Environment = var.environment
      ManagedBy   = "terraform"
    })
  }
}

# -----------------------------------------------------------------------------
# Local Values
# -----------------------------------------------------------------------------
locals {
  # Read the GraphQL schema from the source-of-truth location
  graphql_schema = file("${path.module}/../schema/schema.graphql")
}

# -----------------------------------------------------------------------------
# Module: Cognito (Auth)
# -----------------------------------------------------------------------------
module "cognito" {
  source = "./modules/cognito"

  project             = var.project
  environment         = var.environment
  password_min_length = var.cognito_password_min_length
  alexa_redirect_urls = var.alexa_redirect_urls
}

# -----------------------------------------------------------------------------
# Module: DynamoDB (Data)
# -----------------------------------------------------------------------------
module "dynamodb" {
  source = "./modules/dynamodb"

  project     = var.project
  environment = var.environment
}

# -----------------------------------------------------------------------------
# Module: S3 (Photo Storage)
# -----------------------------------------------------------------------------
module "s3" {
  source = "./modules/s3"

  project                      = var.project
  environment                  = var.environment
  aws_account_id               = var.aws_account_id
  lifecycle_ia_transition_days = var.s3_lifecycle_ia_transition_days
}

# -----------------------------------------------------------------------------
# Module: AppSync (GraphQL API)
# -----------------------------------------------------------------------------
module "appsync" {
  source = "./modules/appsync"

  project              = var.project
  environment          = var.environment
  aws_region           = var.aws_region
  cognito_user_pool_id = module.cognito.user_pool_id
  schema               = local.graphql_schema
  # The Alexa function answers Alexa, not the API
  lambda_function_arns = { for k, v in module.lambda.function_arns : k => v if k != "alexa-skill" }
  lambda_role_arn      = module.lambda.role_arn
}

# -----------------------------------------------------------------------------
# Module: Lambda (Resolvers)
# -----------------------------------------------------------------------------
module "lambda" {
  source = "./modules/lambda"

  project                = var.project
  environment            = var.environment
  aws_region             = var.aws_region
  dynamodb_table_name    = module.dynamodb.table_name
  dynamodb_table_arn     = module.dynamodb.table_arn
  s3_bucket_name         = module.s3.bucket_name
  s3_bucket_arn          = module.s3.bucket_arn
  appsync_api_id         = module.appsync.api_id
  appsync_api_arn        = module.appsync.api_arn
  notification_topic_arn = aws_sns_topic.package_events.arn
  cognito_user_pool_id   = module.cognito.user_pool_id
  cognito_user_pool_arn  = module.cognito.user_pool_arn
  alexa_client_id        = module.cognito.alexa_client_id
  alexa_skill_id         = var.alexa_skill_id
}

# -----------------------------------------------------------------------------
# Module: GitHub OIDC (CI/CD)
# -----------------------------------------------------------------------------
module "github_oidc" {
  source = "./modules/github-oidc"

  project        = var.project
  environment    = var.environment
  aws_region     = var.aws_region
  aws_account_id = var.aws_account_id
  github_repo    = "Ferrusca08/paquetes-admin"
}

# -----------------------------------------------------------------------------
# SNS Topic — Package Events
# Created here (not inside a module) to avoid circular dependencies.
# module.lambda publishes to it; module.notifications subscribes to it.
# -----------------------------------------------------------------------------
resource "aws_sns_topic" "package_events" {
  name = "${var.project}-${var.environment}-package-events"

  tags = {
    Name = "${var.project}-${var.environment}-package-events"
  }
}

# -----------------------------------------------------------------------------
# EventBridge — daily reminder for un-picked-up packages
# Invokes the reminder-handler Lambda once a day.
# -----------------------------------------------------------------------------
resource "aws_cloudwatch_event_rule" "daily_reminder" {
  name                = "${var.project}-${var.environment}-daily-reminder"
  description         = "Daily nudge for packages still waiting to be picked up"
  schedule_expression = "cron(0 17 * * ? *)" # 17:00 UTC ≈ 11:00 America/Mexico_City
}

resource "aws_cloudwatch_event_target" "reminder_target" {
  rule      = aws_cloudwatch_event_rule.daily_reminder.name
  target_id = "reminder-handler"
  arn       = module.lambda.function_arns["reminder-handler"]
}

resource "aws_lambda_permission" "allow_eventbridge_reminder" {
  statement_id  = "AllowEventBridgeInvoke"
  action        = "lambda:InvokeFunction"
  function_name = module.lambda.function_names["reminder-handler"]
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.daily_reminder.arn
}

# -----------------------------------------------------------------------------
# EventBridge — payments of amenity bookings
# Frees what nobody paid in time and approves the receipts nobody reviewed.
# -----------------------------------------------------------------------------
resource "aws_cloudwatch_event_rule" "reservation_payments" {
  name                = "${var.project}-${var.environment}-reservation-payments"
  description         = "Applies the deadlines of amenity bookings that cost"
  schedule_expression = "rate(30 minutes)"
}

resource "aws_cloudwatch_event_target" "reservation_payments" {
  rule      = aws_cloudwatch_event_rule.reservation_payments.name
  target_id = "amenities-resolver"
  arn       = module.lambda.function_arns["amenities-resolver"]
}

resource "aws_lambda_permission" "allow_eventbridge_reservation_payments" {
  statement_id  = "AllowEventBridgeReservationPayments"
  action        = "lambda:InvokeFunction"
  function_name = module.lambda.function_names["amenities-resolver"]
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.reservation_payments.arn
}

# -----------------------------------------------------------------------------
# Module: Notifications (send-notification Lambda + SNS subscription)
# -----------------------------------------------------------------------------
module "notifications" {
  source = "./modules/notifications"

  project             = var.project
  environment         = var.environment
  topic_arn           = aws_sns_topic.package_events.arn
  lambda_role_arn     = module.lambda.role_arn
  dynamodb_table_name = module.dynamodb.table_name
  functions_dist_dir  = "${path.module}/../functions/dist"
}
