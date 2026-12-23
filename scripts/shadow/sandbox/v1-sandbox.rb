# Sandbox only, mounted into V1: production forces HTTPS and the sandbox has no
# TLS. Story preview URLs are built outside a request, so they need the same
# scheme here. Nothing else in V1 is changed.
Rails.application.config.force_ssl = false
Rails.application.routes.default_url_options[:protocol] = "http"
