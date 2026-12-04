// CP Proctor — login / signup / forgot password. Config comes from supabase.js.

const MIN_PASSWORD_LENGTH = 8;

function showStatus(msg, type) {
  const el = document.getElementById('status');
  el.textContent = msg;
  el.className = type;
}

// Confirm-password field is only strictly required for sign up, but we
// show it up front so people don't get surprised by a field appearing later.
const confirmInput = document.getElementById('confirmPassword');
const confirmLabel = document.getElementById('confirmLabel');
confirmInput.style.display = 'block';
confirmLabel.style.display = 'block';

function passwordsMatch() {
  return document.getElementById('password').value === confirmInput.value;
}

confirmInput.addEventListener('input', () => {
  confirmInput.classList.toggle('mismatch', confirmInput.value.length > 0 && !passwordsMatch());
  document.getElementById('mismatchHint').style.display =
    confirmInput.value.length > 0 && !passwordsMatch() ? 'block' : 'none';
});

document.getElementById('loginBtn').addEventListener('click', async () => {
  const email = document.getElementById('email').value.trim();
  const password = document.getElementById('password').value;

  if (!email || !password) {
    showStatus("Enter your email and password.", "error");
    return;
  }

  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { "apikey": SUPABASE_ANON_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password })
    });

    const data = await response.json();

    if (data.access_token) {
      // Don't inherit another account's session/contest/kick state.
      const { user: previous } = await chrome.storage.local.get("user");
      if (!previous || previous.email !== email) {
        await chrome.storage.local.remove([
          "activeSession", "contestActive", "contestOrigin",
          "kicked", "violationCount", "webcamTabId", "pendingViolations"
        ]);
      }
      await chrome.storage.local.set({
        user: {
          email,
          token: data.access_token,
          // Access tokens expire (~1h). The refresh token lets authedFetch()
          // renew silently instead of every write failing with "JWT expired".
          refreshToken: data.refresh_token,
          role: data.user?.user_metadata?.role
        }
      });
      showStatus("Signed in as " + email, "success");
    } else {
      showStatus(data.error_description || data.msg || "Login failed", "error");
    }
  } catch (err) {
    console.error("[CP Proctor] request failed:", err);
    showStatus("Request failed: " + ((err && err.message) ? err.message : err), "error");
  }
});

document.getElementById('signupBtn').addEventListener('click', async () => {
  const email = document.getElementById('email').value.trim();
  const password = document.getElementById('password').value;
  const role = document.getElementById('role').value;

  if (!email || !password) {
    showStatus("Enter your email and password.", "error");
    return;
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    showStatus(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`, "error");
    return;
  }
  if (!passwordsMatch()) {
    showStatus("Passwords don't match.", "error");
    confirmInput.classList.add('mismatch');
    document.getElementById('mismatchHint').style.display = 'block';
    return;
  }

  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/signup`, {
      method: "POST",
      headers: { "apikey": SUPABASE_ANON_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, data: { role } })
    });

    const data = await response.json();

    if (data.id || data.user) {
      showStatus("Account created! Please sign in.", "success");
    } else {
      showStatus(data.error_description || data.msg || "Signup failed", "error");
    }
  } catch (err) {
    console.error("[CP Proctor] request failed:", err);
    showStatus("Request failed: " + ((err && err.message) ? err.message : err), "error");
  }
});

// ===== Forgot password =====
document.getElementById('forgotLink').addEventListener('click', () => {
  document.getElementById('authPanel').style.display = 'none';
  document.getElementById('forgotPanel').style.display = 'block';
  document.getElementById('status').className = '';
  document.getElementById('forgotEmail').value = document.getElementById('email').value;
});

document.getElementById('backToLoginLink').addEventListener('click', () => {
  document.getElementById('forgotPanel').style.display = 'none';
  document.getElementById('authPanel').style.display = 'block';
  document.getElementById('status').className = '';
});

document.getElementById('sendResetBtn').addEventListener('click', async () => {
  const email = document.getElementById('forgotEmail').value.trim();
  if (!email) {
    showStatus("Enter your email first.", "error");
    return;
  }

  // reset-password.html is where Supabase redirects after the emailed link is
  // clicked. This exact URL must be in Supabase's Auth > URL Configuration >
  // Redirect URLs allow-list. See README.md.
  const redirectTo = chrome.runtime.getURL('reset-password.html');

  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/recover?redirect_to=${encodeURIComponent(redirectTo)}`, {
      method: "POST",
      headers: { "apikey": SUPABASE_ANON_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ email })
    });

    if (response.ok) {
      showStatus("If that email has an account, a reset link has been sent.", "success");
    } else {
      const data = await response.json().catch(() => ({}));
      showStatus(data.error_description || data.msg || "Could not send reset email.", "error");
    }
  } catch (err) {
    console.error("[CP Proctor] request failed:", err);
    showStatus("Request failed: " + ((err && err.message) ? err.message : err), "error");
  }
});