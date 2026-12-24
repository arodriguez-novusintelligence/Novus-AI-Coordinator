resource "aws_cognito_user_pool" "app" {
  name                     = local.name
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]
  deletion_protection      = "ACTIVE"
  admin_create_user_config { allow_admin_create_user_only = true }
  lifecycle { prevent_destroy = true }
}
resource "aws_cognito_user_group" "role" {
  for_each     = toset(["admin", "operator"])
  user_pool_id = aws_cognito_user_pool.app.id
  name         = each.key
}
resource "aws_cognito_user_pool_client" "web" {
  name                          = local.name
  user_pool_id                  = aws_cognito_user_pool.app.id
  generate_secret               = false
  enable_token_revocation       = true
  prevent_user_existence_errors = "ENABLED"
  explicit_auth_flows           = ["ALLOW_USER_SRP_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]
}
