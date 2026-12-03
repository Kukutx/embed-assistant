// Model server addresses and where they count: one table for the server rule (privacy.test.ts)
// and the console, which asks the server (models.test.ts).

/** On this network. */
export const ON_NETWORK = [
  "http://localhost:11434/v1", "http://LOCALHOST/v1", "http://127.0.0.1", "http://127.255.1.1", "http://[::1]:8000", "http://[::ffff:127.0.0.1]",
  "http://[::ffff:10.0.0.1]", "http://10.1.2.3", "http://172.16.0.1", "http://172.31.255.255", "http://192.168.1.1", "http://192.168.1.10:11434/v1",
  "http://169.254.1.1", "http://host.docker.internal:1234", "http://ollama.local", "http://gpu.local/v1", "http://ollama", "http://vllm:8000/v1",
  "http://my_ollama:11434", "http://evil.com@localhost", "http://[fd00::1]", "http://[fc00::1]", "http://[fe80::1]", "http://0x7f000001", "http://2130706433",
  "http://0.0.0.0:11434", "http://[::]:8000",
];

/** Outside it. */
export const OUTSIDE = [
  "http://[::ffff:8.8.8.8]", "http://172.15.255.255", "http://172.32.0.1", "http://a@evil.com", "http://[2002:808:808::1]",
  "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]", "http://[64:ff9b::808:808]", "http://[::8.8.8.8]", "http://100.64.0.1", "http://8.8.8.8",
  "http://224.0.0.1", "http://192.0.2.1", "http://198.18.0.1", "http://evil.lan", "http://box.lan", "http://x.internal", "http://foo.home.arpa",
  "http://box.localhost", "http://localhost.evil.com", "http://127.0.0.1.nip.io", "http://localhost%2eevil.com", "https://api.openai.com/v1",
  // A trailing dot, and a public top-level domain without dots.
  "http://localhost./v1", "http://ollama.local.", "http://uz", "http://ai:8000/v1", "http://tk", "http://app",
];
