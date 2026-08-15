# API Probe

<p align="center">
  <img src="docs/api-probe-social-preview-v2.jpg" alt="API Probe multi-protocol API health checks and diagnostics" width="100%">
</p>

[![CI](https://github.com/xydadada/api-probe/actions/workflows/ci.yml/badge.svg)](https://github.com/xydadada/api-probe/actions/workflows/ci.yml)
[![GitHub Marketplace](https://img.shields.io/badge/GitHub%20Marketplace-API%20Probe-2088FF?logo=githubactions&logoColor=white)](https://github.com/marketplace/actions/api-probe-llm-endpoint-health-check)
[![npm](https://img.shields.io/npm/v/api-probe?logo=npm)](https://www.npmjs.com/package/api-probe)
[![npm downloads](https://img.shields.io/npm/dm/api-probe?label=npm%20downloads)](https://www.npmjs.com/package/api-probe)
[![GitHub release](https://img.shields.io/github/v/release/xydadada/api-probe)](https://github.com/xydadada/api-probe/releases/latest)
[![GitHub downloads](https://img.shields.io/github/downloads/xydadada/api-probe/total?label=downloads)](https://github.com/xydadada/api-probe/releases)
[![Node.js 18+](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.en.md) | [简体中文](README.md)

> A local-first OpenAI-compatible API tester and LLM endpoint diagnostics tool for OpenAI Chat, OpenAI Responses, Anthropic, Gemini, and compatible gateways.

API Probe sends a small, real request to the endpoint you choose, validates both the HTTP result and the expected response shape, and reports latency, usage, parsed content, raw responses, and actionable failure classifications. It includes a local web UI for interactive troubleshooting and a CLI for repeatable checks and automation.

## Highlights

- **Two testing modes:** a guided mode for protocol, base URL, key, and model; and a professional mode for fully custom HTTP requests.
- **Multiple protocols:** OpenAI Chat, OpenAI Responses, Anthropic Messages, Gemini `generateContent`, plus common OpenAI-compatible gateways.
- **Useful diagnostics:** distinguishes authentication failures, forbidden access, missing endpoints, rate limits, upstream errors, timeouts, network failures, invalid JSON, business errors, and unexpected response shapes.
- **Local web UI and CLI:** use the browser for quick checks, or use Node.js commands with human-readable or machine-readable JSON output.
- **Provider presets:** 18 editable presets are included for services such as OpenAI, DeepSeek, OpenRouter, Anthropic, Gemini, Qwen, Groq, Together AI, and Ollama.
- **Operational tools:** fetch model lists, test up to 20 models in a batch, inspect New API user models, and probe common balance or usage endpoints used by New API, Sub2API, and OpenAI Billing.
- **No runtime dependency tree:** Node.js 18+ is the only runtime requirement; the repository does not need an `npm install` step to run.
- **Security-conscious defaults:** API keys are not saved in browser profiles, errors and responses are redacted, the local service binds to loopback, and professional mode blocks private-network and cloud-metadata targets.

## Quick start

### Requirements

- Node.js 18 or newer
- Network access to the LLM endpoint you want to test

### Start the local web UI

Run directly from GitHub without cloning:

```bash
npx --yes github:xydadada/api-probe --serve
```

The published npm package can also be started with `npx api-probe --serve`.

Or clone the repository:

Clone the repository and start the local service:

```bash
git clone https://github.com/xydadada/api-probe.git
cd api-probe
npm start
```

Open <http://127.0.0.1:8765> in your browser. The service listens on `127.0.0.1` by default and can be stopped with `Ctrl+C`.

On Windows, you can also run `启动.bat` from the repository directory. It uses PowerShell 7 for Unicode-safe output, checks for Node.js, starts the service on port `8765`, and opens the browser after the local page becomes available.

To choose another port:

```bash
node api-probe.mjs --serve --port 9000
```

Then open <http://127.0.0.1:9000>.

### Portable release

After a version tag is published through the repository's Release workflow, the latest portable archive will be available at:

[Download the latest portable ZIP](https://github.com/xydadada/api-probe/releases/latest/download/api-probe-portable.zip)

The archive contains the CLI, local web UI, provider presets, and Windows launcher. It still requires Node.js 18+.

### Run the offline checks

The test suite uses temporary local mock servers; it does not call a real provider or read a real API key.

```bash
npm test        # Run the offline regression tests
npm run check   # Syntax check plus the full offline test suite
```

## Web UI workflow

The guided mode lets you select a preset or enter a protocol, base URL, API key, and model manually. The result panel shows the status code, elapsed time, selected protocol, model, extracted text, token usage when available, attempted fallback paths, and redacted raw response data.

The advanced tools provide:

- model discovery with one-click copying of model IDs;
- batch testing of up to 20 model names, with results kept in input order;
- New API user-model discovery with a standard `/models` fallback;
- balance and usage probing for common New API, Sub2API, and OpenAI Billing routes;
- local configuration profiles stored in browser `localStorage` without API keys;
- a professional request editor for custom methods, URLs, headers, bodies, `{key}` and `{model}` placeholders, and dot-path response extraction such as `choices.0.message.content`.

An ordinary probe is a real upstream model call. Use a short prompt such as `ping` while diagnosing connectivity, and remember that retries, automatic detection, and batch tests can consume quota.

## Supported protocols

| Protocol | Probe request | Authentication | Notes |
| --- | --- | --- | --- |
| OpenAI Chat | `POST {base}/chat/completions` | `Authorization: Bearer <key>` | OpenAI-compatible; simple mode tolerates common base URLs with or without `/v1`. |
| OpenAI Responses | `POST {base}/responses` | `Authorization: Bearer <key>` | Uses the Responses request and response shape. |
| Anthropic | `POST {base}/v1/messages` | `x-api-key: <key>` and `anthropic-version: 2023-06-01` | If the base URL already ends in `/v1`, it is used as-is. |
| Gemini | `POST {base}/models/{model}:generateContent` | `x-goog-api-key: <key>` | Select Gemini explicitly; `auto` probes OpenAI Chat, OpenAI Responses, and Anthropic, not Gemini. |

Success is not based on HTTP 2xx alone. API Probe also checks for an expected protocol response: `choices` for Chat, `output_text` or `output` for Responses, `content` for Anthropic, and `candidates` for Gemini. A 2xx response containing an error object or an unexpected shape is reported as a failed diagnostic.

Model-list behavior follows the provider ecosystem:

- OpenAI-compatible protocols try `/models` and, when appropriate, `/v1/models`.
- Gemini uses `/models` and parses the returned model names.
- Anthropic has no standard `/models` endpoint in this tool; use a real message probe instead.

## Provider presets and custom gateways

The editable `providers.json` file contains 18 presets: Volcengine Ark (OpenAI and Anthropic modes), DeepSeek, OpenAI, OpenRouter, SiliconFlow, Moonshot/Kimi, Anthropic, Google Gemini, Zhipu, Qwen, Baichuan, StepFun, MiniMax, Yi, Groq, Together AI, and Ollama.

Choose a preset with `--provider` or in the UI. It supplies the base URL, protocol, authentication style, and default model; every field remains editable. To add a compatible gateway without changing code, append a provider record to `providers.json`:

```json
{
  "id": "my-gateway",
  "name": "My Gateway",
  "baseUrl": "https://api.example.com/v1",
  "protocol": "openai-chat",
  "auth": { "type": "bearer" },
  "defaultModel": "my-model",
  "description": "An OpenAI-compatible gateway"
}
```

Supported authentication styles include `bearer`, `x-api-key`, `x-goog-api-key`, `none`, and `custom`. A custom provider can define replacement headers, for example:

```json
"auth": {
  "type": "custom",
  "headers": [{ "X-Custom-Key": "{key}" }]
}
```

## CLI examples

The CLI exits with status `0` for a successful operation and a non-zero status for a failed diagnostic. The examples below use an environment variable so the key does not need to be embedded in the command text.

```bash
# List presets
node api-probe.mjs --list

# Test a preset
node api-probe.mjs --provider deepseek --key "$API_PROBE_KEY" --model deepseek-chat --prompt "ping"

# Test an arbitrary OpenAI-compatible endpoint
node api-probe.mjs --base "https://api.example.com/v1" --key "$API_PROBE_KEY" --type openai-chat --model "my-model"

# Auto-detect OpenAI Chat, OpenAI Responses, or Anthropic
node api-probe.mjs --base "https://api.example.com" --key "$API_PROBE_KEY" --type auto --model "my-model"

# Fetch models
node api-probe.mjs --models --provider openai --key "$API_PROBE_KEY"

# Probe balance or usage endpoints
node api-probe.mjs --balance --base "https://gateway.example.com" --key "$API_PROBE_KEY"

# Test several models; the input is a comma-separated list
node api-probe.mjs --batch --base "https://api.example.com/v1" --key "$API_PROBE_KEY" --type openai-chat --batch-models "model-a,model-b,model-c"

# Fetch New API user models
node api-probe.mjs --user-models --base "https://gateway.example.com" --key "$API_PROBE_KEY"

# Use the professional mode for a custom request
node api-probe.mjs --pro-test --method POST --url "https://api.example.com/v1/chat/completions" --headers '{"Authorization":"Bearer {key}","Content-Type":"application/json"}' --body '{"model":"{model}","messages":[{"role":"user","content":"ping"}]}' --key2 "$API_PROBE_KEY" --model2 "my-model"

# Emit JSON for scripts and CI jobs
node api-probe.mjs --provider openai --key "$API_PROBE_KEY" --model "gpt-4o-mini" --json
```

Use `node api-probe.mjs --help` for the complete option list. In PowerShell, replace `"$API_PROBE_KEY"` with `$env:API_PROBE_KEY`.

### Environment variables

The CLI reads `API_PROBE_BASE_URL`, `API_PROBE_API_KEY`, `API_PROBE_PROTOCOL`, and `API_PROBE_MODEL`, with `OPENAI_BASE_URL` and `OPENAI_API_KEY` as lower-priority fallbacks. Precedence is explicit CLI option > `--provider` preset > `API_PROBE_*` > `OPENAI_*`.

```bash
API_PROBE_BASE_URL=https://api.example.com/v1 \
API_PROBE_API_KEY='<API_KEY>' \
API_PROBE_PROTOCOL=openai-chat \
API_PROBE_MODEL=example-model \
node api-probe.mjs --json
```

Environment variables keep keys out of the command text, but they are not a secret vault. Prefer short-lived or least-privilege credentials and do not publish environment dumps.

The professional mode supports `GET`, `POST`, `PUT`, `DELETE`, and `PATCH`, JSON or text bodies, custom headers, and `{key}` / `{model}` substitution. It is intended for endpoint diagnostics, not as a general-purpose proxy.

## GitHub Actions

API Probe can run as a composite GitHub Action. Keep the credential in an Actions secret and pin the action version:

```yaml
name: LLM endpoint probe

on:
  workflow_dispatch:

jobs:
  probe:
    runs-on: ubuntu-latest
    steps:
      - name: Probe the LLM endpoint
        uses: xydadada/api-probe@v1
        with:
          base-url: https://api.example.com/v1
          api-key: ${{ secrets.LLM_API_KEY }}
          protocol: openai-chat
          model: my-model
          prompt: ping
          timeout-ms: '30000'
```

This action performs a real upstream model request and can consume provider quota or incur charges. Use a minimal prompt, a least-privilege key, and a workflow trigger that matches your cost and availability requirements.

## Security and safe usage

API Probe is designed for local troubleshooting. Please read [SECURITY.md](SECURITY.md) before exposing or automating it.

- **Real requests may cost money.** A successful probe consumes provider quota. Automatic protocol detection may try more than one endpoint, and batch testing makes multiple calls.
- **The service is loopback-only.** The local HTTP service binds to `127.0.0.1` and checks the `Host`, `Origin`, and browser fetch-site headers. Do not expose port `8765` (or a custom port) through port forwarding, a reverse proxy, or a public interface.
- **Keys are not profile data.** Browser profiles save only the provider, protocol, base URL, and model in `localStorage`; they do not save API keys. `localStorage` is not an encrypted vault, and CLI keys may still be visible in shell history or process listings, so use short-lived or least-privilege credentials where possible.
- **Results are redacted.** API keys and URL-encoded key variants are masked in returned URLs, errors, raw response text, parsed JSON, and displayed results. Never put a real key in an issue, screenshot, log, test fixture, or committed file.
- **Redirects do not carry credentials automatically.** Credential-bearing probes use manual redirect handling. If an endpoint returns `3xx`, verify the final API URL and test it explicitly.
- **Professional mode has SSRF defenses.** It allows only HTTP(S), rejects URLs with embedded user information, and blocks loopback, private, link-local, multicast, and cloud-metadata targets, including targets that resolve to restricted addresses. Simple mode can still target local services such as Ollama by design.
- **Resource limits are enforced.** Client request bodies and outbound request bodies are limited to 2 MiB, upstream response bodies to 4 MiB, local JSON responses to 8 MiB, and the local service to eight concurrent paid operations.

For a suspected vulnerability, use GitHub's private vulnerability reporting under the repository's **Security** tab. Do not disclose a live credential or private endpoint in a public issue.

## Contributing

Issues, Discussions, and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md), the [Code of Conduct](CODE_OF_CONDUCT.md), and the [Changelog](CHANGELOG.md) before submitting a substantial change.

1. Keep provider-specific data in `providers.json` when a code change is not needed.
2. Add or update offline regression coverage in `tests/api-probe.test.mjs` for behavior changes.
3. Run `npm run check` and confirm the test suite does not call an external provider.
4. Remove or replace all real API keys, access tokens, private endpoints, and sensitive response data from commits, logs, screenshots, and tests.

## License

API Probe is released under the [MIT License](LICENSE).
