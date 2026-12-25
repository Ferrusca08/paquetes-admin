# =============================================================================
# UrbantIA — Cognito Module
# =============================================================================
# Creates: User Pool, App Client (mobile SRP), 3 user groups.
# =============================================================================

# -----------------------------------------------------------------------------
# User Pool
# -----------------------------------------------------------------------------
resource "aws_cognito_user_pool" "main" {
  name = "${var.project}-${var.environment}-users"

  # Auto-verify email on sign-up
  auto_verified_attributes = ["email"]
  username_attributes      = ["email"]

  # Username is case-insensitive
  username_configuration {
    case_sensitive = false
  }

  password_policy {
    minimum_length                   = var.password_min_length
    require_lowercase                = true
    require_numbers                  = true
    require_symbols                  = false
    require_uppercase                = true
    temporary_password_validity_days = 7
  }

  # Standard attributes
  schema {
    name                     = "email"
    attribute_data_type      = "String"
    required                 = true
    mutable                  = true
    developer_only_attribute = false

    string_attribute_constraints {
      min_length = 1
      max_length = 256
    }
  }

  # Custom attributes for the app
  schema {
    name                     = "buildingId"
    attribute_data_type      = "String"
    required                 = false
    mutable                  = true
    developer_only_attribute = false

    string_attribute_constraints {
      min_length = 0
      max_length = 256
    }
  }

  schema {
    name                     = "residentId"
    attribute_data_type      = "String"
    required                 = false
    mutable                  = true
    developer_only_attribute = false

    string_attribute_constraints {
      min_length = 0
      max_length = 256
    }
  }

  # Account recovery via email
  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  # Email configuration (Cognito default for dev, SES for prod)
  email_configuration {
    email_sending_account = "COGNITO_DEFAULT"
  }

  # Accounts are only created by the backend (residents, guards, admins).
  # No self sign-up: a stranger can't create a login in the pool.
  admin_create_user_config {
    allow_admin_create_user_only = true

    # Sent to every resident/guard the administration registers. Must contain
    # {username} and {####}. Same text for guards, so keep it role-neutral.
    invite_message_template {
      email_subject = "Te damos la bienvenida a UrbantIA"
      sms_message   = "UrbantIA: usuario {username}, contrasena temporal {####}"
      email_message = <<-EOT
        <div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#0B2545;max-width:520px">
          <h2 style="margin:0 0 12px">Ya tienes acceso a UrbantIA</h2>
          <p>La administración de tu condominio te registró en UrbantIA, la app donde te avisamos cuando llega un paquete, das acceso a tus visitas y te enteras de los avisos.</p>
          <p><b>1. Descarga la app:</b> <a href="${var.app_download_url}">${var.app_download_url}</a></p>
          <p><b>2. Inicia sesión con:</b><br>Usuario: <b>{username}</b><br>Contraseña temporal: <b>{####}</b></p>
          <p><b>3.</b> La app te pedirá crear tu propia contraseña.</p>
          <p style="color:#5B6B82;font-size:13px">La contraseña temporal vence en 7 días. Si vence, pide a tu administración que te reenvíe la invitación. Mientras no actives tu cuenta, tus paquetes se entregan con firma en caseta.</p>
        </div>
      EOT
    }
  }

  verification_message_template {
    default_email_option = "CONFIRM_WITH_CODE"
    email_subject        = "UrbantIA — Código de verificación"
    email_message        = "Tu código de verificación es: {####}"
  }
}

# -----------------------------------------------------------------------------
# App Client (Mobile — SRP auth, no client secret)
# -----------------------------------------------------------------------------
resource "aws_cognito_user_pool_client" "mobile" {
  name         = "${var.project}-${var.environment}-mobile"
  user_pool_id = aws_cognito_user_pool.main.id

  # Mobile apps use SRP auth — no client secret
  generate_secret = false

  explicit_auth_flows = [
    "ALLOW_USER_SRP_AUTH",
    "ALLOW_REFRESH_TOKEN_AUTH",
    "ALLOW_USER_PASSWORD_AUTH",
  ]

  supported_identity_providers = ["COGNITO"]

  # Token validity
  token_validity_units {
    access_token  = "hours"
    id_token      = "hours"
    refresh_token = "days"
  }

  access_token_validity  = 1
  id_token_validity      = 1
  refresh_token_validity = 30

  # Prevent user existence errors (security best practice)
  prevent_user_existence_errors = "ENABLED"

  # Read/write custom attributes
  read_attributes = [
    "email",
    "email_verified",
    "custom:buildingId",
    "custom:residentId",
  ]

  # Tenant attributes (custom:buildingId / custom:residentId) are written only
  # by the backend (Admin* APIs). If the app client could write them, a user
  # could repoint their own login at another unit or building. Email must stay
  # writable because it is a required attribute (Cognito rejects the client
  # otherwise); authorization never relies on it — it uses sub and the tenant
  # attributes.
  write_attributes = [
    "email",
  ]
}

# -----------------------------------------------------------------------------
# Alexa account linking — sign-in page + confidential client (code grant)
# -----------------------------------------------------------------------------
resource "aws_cognito_user_pool_domain" "main" {
  domain       = "${var.project}-${var.environment}-acceso"
  user_pool_id = aws_cognito_user_pool.main.id
}

resource "aws_cognito_user_pool_client" "alexa" {
  name         = "${var.project}-${var.environment}-alexa"
  user_pool_id = aws_cognito_user_pool.main.id

  # Amazon keeps the secret; the token only proves who the resident is.
  generate_secret                      = true
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid"]
  callback_urls                        = var.alexa_redirect_urls
  supported_identity_providers         = ["COGNITO"]
  explicit_auth_flows                  = ["ALLOW_REFRESH_TOKEN_AUTH"]

  token_validity_units {
    access_token  = "hours"
    id_token      = "hours"
    refresh_token = "days"
  }
  access_token_validity = 1
  id_token_validity     = 1
  # Linking again every month would make the skill useless
  refresh_token_validity = 365

  enable_token_revocation       = true
  prevent_user_existence_errors = "ENABLED"
  read_attributes               = ["email"]
  write_attributes              = ["email"]
}

# -----------------------------------------------------------------------------
# User Groups
# -----------------------------------------------------------------------------
resource "aws_cognito_user_group" "guardias" {
  name         = "guardias"
  user_pool_id = aws_cognito_user_pool.main.id
  description  = "Security guards — register and deliver packages"
  precedence   = 2
}

resource "aws_cognito_user_group" "residentes" {
  name         = "residentes"
  user_pool_id = aws_cognito_user_pool.main.id
  description  = "Building residents — receive packages"
  precedence   = 3
}

resource "aws_cognito_user_group" "superadmins" {
  name         = "superadmins"
  user_pool_id = aws_cognito_user_pool.main.id
  description  = "UrbantIA staff — every building (onboarding, support)"
  precedence   = 0
}

resource "aws_cognito_user_group" "admins" {
  name         = "admins"
  user_pool_id = aws_cognito_user_pool.main.id
  description  = "Building administrators — manage buildings, units, residents"
  precedence   = 1
}
