# One-shot certificate generator for the field kit (SPEC-V2 §7). Built at
# install time; running it needs no network.
FROM alpine:3.21
RUN apk add --no-cache openssl
COPY generate.sh /usr/local/bin/generate.sh
ENTRYPOINT ["sh", "/usr/local/bin/generate.sh"]
