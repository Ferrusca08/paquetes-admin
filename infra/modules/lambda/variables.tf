# =============================================================================
# UrbantIA — Lambda Module Variables
# =============================================================================

variable "project" {
  description = "Project name prefix"
  type        = string
}

variable "environment" {
  description = "Environment name"
  type        = string
}

variable "aws_region" {
  description = "AWS region"
  type        = string
}

variable "dynamodb_table_name" {
  description = "DynamoDB table name"
  type        = string
}

variable "dynamodb_table_arn" {
  description = "DynamoDB table ARN"
  type        = string
}

variable "s3_bucket_name" {
  description = "S3 uploads bucket name"
  type        = string
}

variable "s3_bucket_arn" {
  description = "S3 uploads bucket ARN"
  type        = string
}

variable "appsync_api_id" {
  description = "AppSync GraphQL API ID"
  type        = string
}

variable "appsync_api_arn" {
  description = "AppSync GraphQL API ARN"
  type        = string
}

variable "notification_topic_arn" {
  description = "SNS topic ARN for package events (passed to register-package env)"
  type        = string
  default     = ""
}

variable "cognito_user_pool_id" {
  description = "Cognito User Pool ID (for provisioning resident/guard logins)"
  type        = string
  default     = ""
}

variable "cognito_user_pool_arn" {
  description = "Cognito User Pool ARN (for IAM scoping of admin actions)"
  type        = string
  default     = ""
}

variable "alexa_client_id" {
  description = "Cognito app client used by Alexa account linking"
  type        = string
  default     = ""
}

variable "alexa_skill_id" {
  description = "Alexa skill ID (amzn1.ask.skill...). Empty until the skill is created."
  type        = string
  default     = ""
}
