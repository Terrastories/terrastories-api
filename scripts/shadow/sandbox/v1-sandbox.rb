# Sandbox only, mounted into V1: production forces HTTPS and the sandbox has no
# TLS. Nothing else in V1 is changed.
Rails.application.config.force_ssl = false
