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

// ../pi-multi-account/node_modules/@earendil-works/pi-ai/dist/auth/oauth/xai.js
var XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
var XAI_SCOPE = "openid profile email offline_access grok-cli:access api:access";
var XAI_DEVICE_CODE_URL = "https://auth.x.ai/oauth2/device/code";
var XAI_TOKEN_URL = "https://auth.x.ai/oauth2/token";
var REFRESH_SKEW_MS = 5 * 60 * 1e3;
var DEFAULT_TOKEN_LIFETIME_SECONDS = 3600;
function requiredString(body, field) {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid xAI OAuth response field: ${field}`);
  }
  return value;
}
function positiveNumber(body, field) {
  const value = body[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid xAI OAuth response field: ${field}`);
  }
  return value;
}
function validateVerificationUri(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Untrusted verification URI in xAI OAuth response");
  }
  if (url.protocol !== "https:") {
    throw new Error("Untrusted verification URI in xAI OAuth response");
  }
  return url.href;
}
async function postForm(url, fields, signal) {
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams(fields),
      signal
    });
  } catch (error) {
    if (signal.aborted) {
      throw new Error("Login cancelled");
    }
    throw error;
  }
  let body;
  try {
    const parsed = await response.json();
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    if (signal.aborted) {
      throw new Error("Login cancelled");
    }
    throw new Error(`xAI OAuth returned invalid JSON (HTTP ${response.status})`);
  }
  return {
    ok: response.ok,
    status: response.status,
    body
  };
}
function requestFailure(action, response) {
  const error = typeof response.body.error === "string" ? response.body.error : void 0;
  const description = typeof response.body.error_description === "string" ? response.body.error_description : void 0;
  const detail = [error, description].filter(Boolean).join(": ");
  return new Error(`xAI OAuth ${action} failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
}
function parseDeviceCode(body) {
  const interval = body.interval;
  const intervalSeconds = typeof interval === "number" && Number.isFinite(interval) && interval > 0 ? interval : void 0;
  const verificationUriComplete = typeof body.verification_uri_complete === "string" && body.verification_uri_complete.length > 0 ? validateVerificationUri(body.verification_uri_complete) : void 0;
  return {
    deviceCode: requiredString(body, "device_code"),
    userCode: requiredString(body, "user_code"),
    verificationUri: validateVerificationUri(requiredString(body, "verification_uri")),
    verificationUriComplete,
    intervalSeconds,
    expiresInSeconds: positiveNumber(body, "expires_in")
  };
}
function credentialsFromTokenResponse(body, previousRefreshToken) {
  const access = requiredString(body, "access_token");
  const refresh = body.refresh_token === void 0 && previousRefreshToken ? previousRefreshToken : requiredString(body, "refresh_token");
  const expiresInSeconds = body.expires_in === void 0 ? DEFAULT_TOKEN_LIFETIME_SECONDS : positiveNumber(body, "expires_in");
  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + expiresInSeconds * 1e3 - REFRESH_SKEW_MS
  };
}
async function requestDeviceCode(signal) {
  const response = await postForm(XAI_DEVICE_CODE_URL, {
    client_id: XAI_CLIENT_ID,
    scope: XAI_SCOPE,
    referrer: "pi"
  }, signal);
  if (!response.ok) {
    throw requestFailure("device authorization", response);
  }
  return parseDeviceCode(response.body);
}
async function pollForTokens(device, signal) {
  return pollOAuthDeviceCodeFlow({
    intervalSeconds: device.intervalSeconds,
    expiresInSeconds: device.expiresInSeconds,
    waitBeforeFirstPoll: true,
    signal,
    poll: async () => {
      const response = await postForm(XAI_TOKEN_URL, {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: XAI_CLIENT_ID,
        device_code: device.deviceCode
      }, signal);
      if (response.ok) {
        return { status: "complete", value: credentialsFromTokenResponse(response.body) };
      }
      const error = response.body.error;
      if (error === "authorization_pending") {
        return { status: "pending" };
      }
      if (error === "slow_down") {
        const interval = response.body.interval;
        return { status: "slow_down", intervalSeconds: typeof interval === "number" ? interval : void 0 };
      }
      if (error === "access_denied" || error === "authorization_denied") {
        return { status: "failed", message: "xAI device authorization was denied" };
      }
      if (error === "expired_token") {
        return { status: "failed", message: "xAI device code expired" };
      }
      return { status: "failed", message: requestFailure("device token polling", response).message };
    }
  });
}
async function loginXai(interaction) {
  const device = await requestDeviceCode(interaction.signal);
  interaction.notify({
    type: "device_code",
    userCode: device.userCode,
    verificationUri: device.verificationUriComplete ?? device.verificationUri,
    intervalSeconds: device.intervalSeconds,
    expiresInSeconds: device.expiresInSeconds
  });
  return pollForTokens(device, interaction.signal);
}
async function refreshXaiToken(refreshToken, signal) {
  const response = await postForm(XAI_TOKEN_URL, {
    grant_type: "refresh_token",
    client_id: XAI_CLIENT_ID,
    refresh_token: refreshToken
  }, signal);
  if (!response.ok) {
    throw requestFailure("token refresh", response);
  }
  return credentialsFromTokenResponse(response.body, refreshToken);
}
var xaiOAuth = {
  name: "xAI (Grok/X subscription)",
  isSubscription: true,
  loginLabel: "Sign in with SuperGrok or X Premium",
  login: loginXai,
  refresh: (credential, signal) => refreshXaiToken(credential.refresh, signal),
  async toAuth(credential) {
    return { apiKey: credential.access };
  }
};
export {
  xaiOAuth
};
