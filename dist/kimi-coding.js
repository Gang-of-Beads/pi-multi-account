var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : typeof Proxy !== "undefined" ? new Proxy(x, {
  get: (a, b) => (typeof require !== "undefined" ? require : a)[b]
}) : x)(function(x) {
  if (typeof require !== "undefined") return require.apply(this, arguments);
  throw Error('Dynamic require of "' + x + '" is not supported');
});

// ../pi-multi-account/node_modules/@earendil-works/pi-ai/dist/utils/provider-env.js
var procEnvCache = null;
function getBunSandboxEnvValue(name) {
  if (typeof process === "undefined" || !process.versions?.bun || Object.keys(process.env).length > 0) {
    return void 0;
  }
  if (procEnvCache === null) {
    procEnvCache = /* @__PURE__ */ new Map();
    try {
      const { readFileSync } = __require("node:fs");
      const data = readFileSync("/proc/self/environ", "utf-8");
      for (const entry of data.split("\0")) {
        const idx = entry.indexOf("=");
        if (idx > 0) {
          procEnvCache.set(entry.slice(0, idx), entry.slice(idx + 1));
        }
      }
    } catch {
    }
  }
  return procEnvCache.get(name);
}
function getProviderEnvValue(name, env) {
  return env?.[name] || (typeof process !== "undefined" ? process.env[name] : void 0) || getBunSandboxEnvValue(name) || void 0;
}

// ../pi-multi-account/node_modules/@earendil-works/pi-ai/dist/utils/sleep.js
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal.reason);
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// ../pi-multi-account/node_modules/@earendil-works/pi-ai/dist/auth/oauth/device-code.js
var CANCEL_MESSAGE = "Login cancelled";
var TIMEOUT_MESSAGE = "Device flow timed out";
var SLOW_DOWN_TIMEOUT_MESSAGE = "Device flow timed out after one or more slow_down responses. This is often caused by clock drift in WSL or VM environments. Please sync or restart the VM clock and try again.";
var MINIMUM_INTERVAL_MS = 1e3;
var DEFAULT_POLL_INTERVAL_SECONDS = 5;
var SLOW_DOWN_INTERVAL_INCREMENT_MS = 5e3;
function abortableSleep(ms, signal, cancelMessage) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error(cancelMessage));
      return;
    }
    const onAbort = () => {
      clearTimeout(timeout);
      reject(new Error(cancelMessage));
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
async function pollOAuthDeviceCodeFlow(options) {
  const deadline = typeof options.expiresInSeconds === "number" ? Date.now() + options.expiresInSeconds * 1e3 : Number.POSITIVE_INFINITY;
  let intervalMs = Math.max(MINIMUM_INTERVAL_MS, Math.floor((options.intervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS) * 1e3));
  let slowDownResponses = 0;
  if (options.waitBeforeFirstPoll) {
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await abortableSleep(Math.min(intervalMs, remainingMs), options.signal, CANCEL_MESSAGE);
    }
  }
  while (Date.now() < deadline) {
    if (options.signal.aborted) {
      throw new Error(CANCEL_MESSAGE);
    }
    const result = await options.poll();
    if (result.status === "complete") {
      return result.value;
    }
    if (result.status === "failed") {
      throw new Error(result.message);
    }
    if (result.status === "slow_down") {
      slowDownResponses += 1;
      intervalMs = typeof result.intervalSeconds === "number" && Number.isFinite(result.intervalSeconds) && result.intervalSeconds > 0 ? Math.max(MINIMUM_INTERVAL_MS, Math.floor(result.intervalSeconds * 1e3)) : Math.max(MINIMUM_INTERVAL_MS, intervalMs + SLOW_DOWN_INTERVAL_INCREMENT_MS);
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    await abortableSleep(Math.min(intervalMs, remainingMs), options.signal, CANCEL_MESSAGE);
  }
  throw new Error(slowDownResponses > 0 ? SLOW_DOWN_TIMEOUT_MESSAGE : TIMEOUT_MESSAGE);
}

// ../pi-multi-account/node_modules/@earendil-works/pi-ai/dist/auth/oauth/trusted-url.js
function trustedHttpUrl(value) {
  if (typeof value !== "string" || !URL.canParse(value))
    return null;
  const url = new URL(value);
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
}

// ../pi-multi-account/node_modules/@earendil-works/pi-ai/dist/auth/oauth/kimi-coding.js
var CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
var DEFAULT_OAUTH_HOST = "https://auth.kimi.com";
var DEVICE_CODE_TIMEOUT_SECONDS = 15 * 60;
var DEFAULT_POLL_INTERVAL_SECONDS2 = 5;
var REQUEST_TIMEOUT_MS = 30 * 1e3;
var REFRESH_MAX_RETRIES = 3;
function getOauthHost() {
  const override = getProviderEnvValue("KIMI_CODE_OAUTH_HOST") || getProviderEnvValue("KIMI_OAUTH_HOST");
  return (override || DEFAULT_OAUTH_HOST).replace(/\/+$/, "");
}
function requestSignal(signal) {
  return AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), signal]);
}
function formUrlEncode(fields) {
  return new URLSearchParams(fields).toString();
}
async function readJson(response) {
  try {
    const json = await response.json();
    return json && typeof json === "object" ? json : null;
  } catch {
    return null;
  }
}
async function startDeviceAuthorization(oauthHost, signal) {
  const response = await fetch(`${oauthHost}/api/oauth/device_authorization`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: formUrlEncode({ client_id: CLIENT_ID }),
    signal: requestSignal(signal)
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Kimi Code device authorization failed with status ${response.status}${text ? `: ${text}` : ""}`);
  }
  const json = await readJson(response);
  const deviceCode = json?.device_code;
  const userCode = json?.user_code;
  const verificationUri = trustedHttpUrl(json?.verification_uri);
  const verificationUriComplete = trustedHttpUrl(json?.verification_uri_complete);
  if (typeof deviceCode !== "string" || typeof userCode !== "string" || !verificationUri || !verificationUriComplete) {
    throw new Error(`Invalid Kimi Code device authorization response: ${JSON.stringify(json)}`);
  }
  const interval = json?.interval;
  const expiresIn = json?.expires_in;
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete,
    intervalSeconds: typeof interval === "number" && Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_POLL_INTERVAL_SECONDS2,
    expiresInSeconds: typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEVICE_CODE_TIMEOUT_SECONDS
  };
}
function parseTokenResponse(json, operation) {
  const accessToken = json?.access_token;
  const refreshToken2 = json?.refresh_token;
  const expiresIn = json?.expires_in;
  if (typeof accessToken !== "string" || !accessToken || typeof refreshToken2 !== "string" || !refreshToken2 || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error(`Kimi Code token ${operation} response missing fields: ${JSON.stringify(json)}`);
  }
  return {
    access: accessToken,
    refresh: refreshToken2,
    expires: Date.now() + expiresIn * 1e3
  };
}
async function pollForToken(oauthHost, device, signal) {
  return pollOAuthDeviceCodeFlow({
    intervalSeconds: device.intervalSeconds,
    expiresInSeconds: device.expiresInSeconds,
    waitBeforeFirstPoll: true,
    signal,
    poll: async () => {
      const response = await fetch(`${oauthHost}/api/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: formUrlEncode({
          client_id: CLIENT_ID,
          device_code: device.deviceCode,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code"
        }),
        signal: requestSignal(signal)
      });
      if (response.status >= 500) {
        const text = await response.text().catch(() => "");
        return {
          status: "failed",
          message: `Kimi Code device token request failed with status ${response.status}${text ? `: ${text}` : ""}`
        };
      }
      const json = await readJson(response);
      if (response.ok && typeof json?.access_token === "string") {
        try {
          return { status: "complete", value: parseTokenResponse(json, "poll") };
        } catch (error2) {
          return { status: "failed", message: error2 instanceof Error ? error2.message : String(error2) };
        }
      }
      const error = json?.error;
      const description = typeof json?.error_description === "string" ? `: ${json.error_description}` : "";
      if (error === "authorization_pending") {
        return { status: "pending" };
      }
      if (error === "slow_down") {
        const interval = json?.interval;
        return {
          status: "slow_down",
          intervalSeconds: typeof interval === "number" && interval > 0 ? interval : void 0
        };
      }
      if (error === "expired_token") {
        return { status: "failed", message: "Kimi Code device authorization expired. Please restart login." };
      }
      if (error === "access_denied") {
        return { status: "failed", message: "Kimi Code login was denied." };
      }
      return {
        status: "failed",
        message: `Kimi Code device token request failed (status ${response.status})${typeof error === "string" ? `: ${error}${description}` : ""}`
      };
    }
  });
}
function isRetryableRefreshFailure(response) {
  return response.status === 429 || response.status >= 500;
}
async function refreshToken(oauthHost, refreshTokenValue, signal) {
  let lastError;
  for (let attempt = 0; attempt <= REFRESH_MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await sleep(1e3 * 2 ** (attempt - 1), signal);
    }
    if (signal.aborted) {
      throw new Error("Kimi Code token refresh aborted");
    }
    let response;
    try {
      response = await fetch(`${oauthHost}/api/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: formUrlEncode({
          client_id: CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: refreshTokenValue
        }),
        signal: requestSignal(signal)
      });
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      continue;
    }
    const json = await readJson(response);
    if (response.ok) {
      return parseTokenResponse(json, "refresh");
    }
    if (response.status === 401 || response.status === 403 || json?.error === "invalid_grant") {
      const description = typeof json?.error_description === "string" ? `: ${json.error_description}` : "";
      throw new Error(`Kimi Code token refresh unauthorized (status ${response.status})${description}`);
    }
    if (isRetryableRefreshFailure(response) && attempt < REFRESH_MAX_RETRIES) {
      lastError = new Error(`Kimi Code token refresh failed with status ${response.status}`);
      continue;
    }
    const text = JSON.stringify(json);
    throw new Error(`Kimi Code token refresh failed with status ${response.status}${text ? `: ${text}` : ""}`);
  }
  throw lastError ?? new Error("Kimi Code token refresh failed");
}
async function loginKimiCoding(interaction) {
  const oauthHost = getOauthHost();
  const device = await startDeviceAuthorization(oauthHost, interaction.signal);
  interaction.notify({
    type: "device_code",
    userCode: device.userCode,
    verificationUri: device.verificationUriComplete,
    intervalSeconds: device.intervalSeconds,
    expiresInSeconds: device.expiresInSeconds
  });
  const token = await pollForToken(oauthHost, device, interaction.signal);
  return { type: "oauth", access: token.access, refresh: token.refresh, expires: token.expires };
}
var kimiCodingOAuth = {
  name: "Kimi Code (subscription)",
  isSubscription: true,
  loginLabel: "Sign in with Kimi Code",
  login: loginKimiCoding,
  refresh: async (credential, signal) => {
    const token = await refreshToken(getOauthHost(), credential.refresh, signal);
    return { type: "oauth", access: token.access, refresh: token.refresh, expires: token.expires };
  },
  async toAuth(credential) {
    return { headers: { Authorization: `Bearer ${credential.access}` } };
  }
};
export {
  kimiCodingOAuth
};
