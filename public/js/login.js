/**
 * login.js — Multi-Hospital SaaS Login Page Controller
 */

function getTpaDeviceId() {
    let id = localStorage.getItem('tpa_device_id');
    if (!id) {
        id = 'DEV-' + Math.random().toString(36).substring(2, 10).toUpperCase() + '-' + Date.now().toString(36).toUpperCase();
        localStorage.setItem('tpa_device_id', id);
    }
    return id;
}

document.addEventListener('DOMContentLoaded', async () => {
    try {
        const commRes = await fetch('/api/commercial/status', { credentials: 'include' });
        if (commRes.ok) {
            const commJson = await commRes.json();
            const d = commJson.data;
            if (d) {
                // Only auto-redirect to onboarding when zero hospitals exist yet (fresh cloud SaaS instance)
                if (d.requireActivation && Number(d.registeredHospitalsCount || 0) === 0 && !d.isActivated) {
                    window.location.href = 'activation.html';
                    return;
                }
                const licBox = document.getElementById('loginLicenseStatus');
                if (licBox) {
                    if (d.isActivated && d.hospitalName) {
                        licBox.innerHTML = `<span style="background:#e0f2fe;color:#0369a1;padding:3px 10px;border-radius:999px;font-weight:600;">${d.hospitalName} &bull; ${d.planTier} (${d.daysRemaining}d left)</span>`;
                    } else if (d.registeredHospitalsCount > 0) {
                        licBox.innerHTML = `<span style="background:#f1f5f9;color:#334155;padding:3px 10px;border-radius:999px;font-weight:600;">Multi-Hospital SaaS &bull; ${d.registeredHospitalsCount} Hospital(s)</span>`;
                    }
                }
            }
        }
    } catch (_) {}

    try {
        const res = await fetch('/api/auth/me', { credentials: 'include' });
        if (res.ok) {
            const data = await res.json();
            if (data && data.success) {
                const target = (data.data && data.data.destination) ? data.data.destination : 'dashboard.html';
                window.location.href = target;
                return;
            }
        }
    } catch (_) {}

    const lastUser = localStorage.getItem('lastUsername');
    if (lastUser) {
        const usernameInput = document.getElementById('username');
        if (usernameInput) usernameInput.value = lastUser;
    }

    const loginForm = document.getElementById('loginForm');
    if (!loginForm) return;

    loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const btn = loginForm.querySelector('button[type="submit"]');
        const errDiv = document.getElementById('loginError');
        const username = (document.getElementById('username')?.value || '').trim();
        const password = document.getElementById('password')?.value || '';

        if (!username || !password) {
            if (errDiv) {
                errDiv.textContent = 'Please enter both username and password.';
                errDiv.style.display = 'block';
            }
            return;
        }

        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Signing in...';
        }
        if (errDiv) {
            errDiv.style.display = 'none';
            errDiv.textContent = '';
        }

        try {
            const res = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({ username, password, deviceId: getTpaDeviceId() })
            });

            const data = await res.json();

            if (res.status === 402 || (data && data.code === 'LICENSE_REQUIRED')) {
                const hParam = data.hospitalId ? `?hospitalId=${encodeURIComponent(data.hospitalId)}` : '';
                window.location.href = `activation.html${hParam}`;
                return;
            }

            if (res.ok && data.success && data.data) {
                localStorage.setItem('lastUsername', username);
                localStorage.setItem('userFullName', data.data.full_name || username);
                localStorage.setItem('userRole', data.data.role);
                localStorage.setItem('userId', data.data.user_id);
                if (data.data.hospital_id) {
                    localStorage.setItem('hospitalId', data.data.hospital_id);
                    localStorage.setItem('hospitalName', data.data.hospital_name || '');
                }

                const target = (data.data && data.data.destination) ? data.data.destination : 'dashboard.html';
                window.location.href = target;
            } else if (res.status === 423) {
                if (errDiv) {
                    errDiv.textContent = 'Account is temporarily locked due to too many failed attempts. Please try again in 15 minutes.';
                    errDiv.style.display = 'block';
                }
            } else {
                if (errDiv) {
                    errDiv.textContent = data.error || 'Invalid username or password. Please try again.';
                    errDiv.style.display = 'block';
                }
            }
        } catch (_) {
            if (errDiv) {
                errDiv.textContent = 'Connection error. Please ensure the server is running.';
                errDiv.style.display = 'block';
            }
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = 'Sign In';
            }
        }
    });
});
