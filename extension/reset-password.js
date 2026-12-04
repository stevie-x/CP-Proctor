// CP Proctor — password reset landing page. Config comes from supabase.js.

const MIN_PASSWORD_LENGTH = 8;

function showStatus(msg, type) {
  const el = document.getElementById('status');
  el.textContent = msg;
  el.className = type;
}

// Supabase redirects back here with the recovery session in the URL
// fragment, e.g. #access_token=...&type=recovery&refresh_token=...
function parseHashParams() {
  const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
  const params = new URLSearchParams(hash);
  return {
    accessToken: params.get('access_token'),
    type: params.get('type')
  };
}

const { accessToken, type } = parseHashParams();

// The token is in memory now; don't leave it in the address bar / history.
if (accessToken) history.replaceState(null, '', window.location.pathname);

if (!accessToken || type !== 'recovery') {
  document.getElementById('formPanel').style.display = 'none';
  showStatus("This page must be opened from the password reset link in your email.", "error");
} else {
  const newPasswordInput = document.getElementById('newPassword');
  const confirmInput = document.getElementById('confirmNewPassword');

  function passwordsMatch() {
    return newPasswordInput.value === confirmInput.value;
  }

  confirmInput.addEventListener('input', () => {
    const mismatch = confirmInput.value.length > 0 && !passwordsMatch();
    confirmInput.classList.toggle('mismatch', mismatch);
    document.getElementById('mismatchHint').style.display = mismatch ? 'block' : 'none';
  });

  document.getElementById('resetBtn').addEventListener('click', async () => {
    const newPassword = newPasswordInput.value;

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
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
      const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
        method: "PUT",
        headers: {
          "apikey": SUPABASE_ANON_KEY,
          "Authorization": `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ password: newPassword })
      });

      if (response.ok) {
        document.getElementById('formPanel').style.display = 'none';
        showStatus("Password updated. You can close this tab and sign in.", "success");
      } else {
        const data = await response.json().catch(() => ({}));
        showStatus(data.error_description || data.msg || "Could not update password.", "error");
      }
    } catch (err) {
      console.error("[CP Proctor] request failed:", err);
    showStatus("Request failed: " + ((err && err.message) ? err.message : err), "error");
    }
  });
}