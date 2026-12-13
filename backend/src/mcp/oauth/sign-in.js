const signIn = document.getElementById('sign-in');
const secondFactor = document.getElementById('second-factor');
const verify = document.getElementById('verify');
const statusMessage = document.getElementById('status');
let challenge;

function submit(form, endpoint, payload, success) {
    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const button = form.querySelector('button');
        button.disabled = true;
        statusMessage.textContent = '';
        try {
            const response = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload()),
                mode: 'same-origin',
                redirect: 'error',
            });
            const result = await response.json();
            if (!response.ok) {
                statusMessage.textContent = result.message || 'Sign-in failed.';
                return;
            }
            success(result);
        } catch {
            statusMessage.textContent = 'Could not sign in. Try again.';
        } finally {
            button.disabled = false;
        }
    });
}

if (signIn) {
    submit(signIn, '/api/auth/login', () => ({
        email: document.getElementById('email').value,
        password: document.getElementById('password').value,
    }), (result) => {
        document.getElementById('password').value = '';
        if (result.secondFactor) {
            challenge = result.secondFactor;
            secondFactor.hidden = false;
            document.getElementById('verification').focus();
        } else {
            window.location.reload();
        }
    });

    submit(secondFactor, '/api/auth/second-factor', () => ({
        challenge,
        code: document.getElementById('verification').value,
    }), () => window.location.reload());
}

// A session from an earlier sign-in confirms who the user is before it approves an app.
if (verify) {
    submit(verify, '/api/account/verify', () => {
        const code = document.getElementById('verify-code');
        return {
            password: document.getElementById('verify-password').value,
            code: code ? code.value : undefined,
        };
    }, () => window.location.reload());
}
