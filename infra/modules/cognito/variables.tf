# =============================================================================
# UrbantIA — Cognito Module Variables
# =============================================================================

variable "project" {
  description = "Project name prefix"
  type        = string
}

variable "environment" {
  description = "Environment name"
  type        = string
}

variable "password_min_length" {
  description = "Minimum password length"
  type        = number
  default     = 8
}

variable "app_download_url" {
  description = "Link in the invitation email where residents download the app (store page once published)."
  type        = string
  default     = "https://ferrusca08.github.io/packtrack-landing/"
}

variable "alexa_redirect_urls" {
  description = "Redirect URLs shown by the Alexa developer console (Account Linking)"
  type        = list(string)
}
