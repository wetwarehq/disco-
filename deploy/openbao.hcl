# OpenBao v2.7+ local loopback config for disco secrets (STORE openbao + ENCRYPTION P==BQP)
# Every secret value stored in KV v2 is already client-side sealed with X25519MLKEM1024/768 + AES-256-GCM.
ui = false
disable_mlock = true
api_addr = "http://127.0.0.1:8200"

storage "file" {
  path = "/var/lib/openbao/data"
}

listener "tcp" {
  address     = "127.0.0.1:8200"
  tls_disable = true
  # When enabling TLS, enforce PQC key exchange:
  # tls_disable                  = false
  # tls_cert_file                = "/etc/openbao/tls.crt"
  # tls_key_file                 = "/etc/openbao/tls.key"
  # tls_min_version              = "tls13"
  # tls_key_exchange_preferences = ["X25519MLKEM768", "SecP384r1MLKEM1024", "MLKEM1024"]
}

# Static auto-unseal from root-only /etc/credstore/openbao.seal.key (32-byte raw or base64 key)
# injected via systemd ImportCredential=openbao.seal.key so reboots unseal unattended.
seal "static" {
  current_key_id = "disco-seal-v1"
  current_key    = "file:///run/credentials/disco-openbao.service/openbao.seal.key"
}
