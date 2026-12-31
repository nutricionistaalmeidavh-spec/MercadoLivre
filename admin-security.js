// Face ID / senha: entrada no painel, cadastro de aparelhos e confirmação antes de emitir licença.
window.ArtisysSecurity = (() => {
  const supported = Boolean(window.isSecureContext && window.PublicKeyCredential && navigator.credentials);
  const text = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const encode = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const decode = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=')), ch => ch.charCodeAt(0));

  async function send(url, data) {
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...(data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }) });
    const out = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(out.error || out.message || 'Não foi possível concluir agora.'), { status: response.status });
    return out;
  }
  const call = (action, data) => send(`/api/passkeys/${action}`, data);
  const friendly = error => ['NotAllowedError', 'AbortError'].includes(error.name) ? 'Face ID cancelado ou sem chave neste aparelho. Use a senha.' : error.name === 'InvalidStateError' ? 'Este aparelho já está cadastrado.' : error.message;

  async function ceremony(action, extra = {}) {
    const { id, options } = await call(`${action}-options`, extra);
    const list = items => items?.map(item => ({ ...item, id: decode(item.id) }));
    const publicKey = { ...options, challenge: decode(options.challenge) };
    const register = action === 'register';
    const credential = register
      ? await navigator.credentials.create({ publicKey: { ...publicKey, user: { ...options.user, id: decode(options.user.id) }, excludeCredentials: list(options.excludeCredentials) } })
      : await navigator.credentials.get({ publicKey: { ...publicKey, allowCredentials: list(options.allowCredentials) } });
    const { response } = credential;
    const payload = register
      ? { clientDataJSON: encode(response.clientDataJSON), attestationObject: encode(response.attestationObject), transports: response.getTransports?.() || [] }
      : { clientDataJSON: encode(response.clientDataJSON), authenticatorData: encode(response.authenticatorData), signature: encode(response.signature), userHandle: response.userHandle ? encode(response.userHandle) : undefined };
    return call(action, { id, label: extra.label, response: { id: credential.id, rawId: encode(credential.rawId), type: credential.type, response: payload, clientExtensionResults: credential.getClientExtensionResults() } });
  }

  const css = document.createElement('style');
  css.textContent = `.sec-dialog{width:min(430px,calc(100vw - 28px));border:0;border-radius:20px;padding:20px;color:#10231a;font:inherit;box-shadow:0 24px 70px rgba(16,35,26,.28)}.sec-dialog::backdrop{background:rgba(16,35,26,.5)}.sec-dialog h2{margin:0 0 8px;font-size:19px}.sec-dialog p{margin:0 0 14px;line-height:1.45;font-size:14px;color:#40534a;overflow-wrap:anywhere}.sec-dialog button,.sec-row button{font:inherit;font-weight:800;border:0;border-radius:12px;min-height:46px;padding:10px 14px;background:#eaf0ed;color:#193a2a;cursor:pointer}.sec-dialog button{width:100%;margin-top:8px}.sec-dialog .sec-main{background:#12623a;color:#fff}.sec-dialog button:disabled{opacity:.6}.sec-dialog label,.sec-field{display:grid;gap:6px;font-size:13px;font-weight:800;margin-top:12px}.sec-dialog input,.sec-field input{font:inherit;font-size:16px;border:1px solid #c9d7cf;border-radius:12px;padding:12px;width:100%;box-sizing:border-box}.sec-error{color:#962f2b!important;margin:10px 0 0!important}.sec-error:empty{display:none}.sec-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-top:1px solid #edf1ee;font-size:14px}`;
  document.head.append(css);

  /** Mostra o que vai acontecer, confirma a pessoa e executa. Devolve null se ela desistir. */
  async function confirmAndRun({ title, description, button, run }) {
    const { keys = [], confirmed } = await call('list');
    const face = supported && keys.length > 0;
    return new Promise(resolve => {
      const dialog = document.createElement('dialog');
      dialog.className = 'sec-dialog';
      dialog.setAttribute('aria-labelledby', 'secTitle');
      const controls = confirmed
        ? `<button class="sec-main" type="submit" data-mode="go">${text(button)}</button>`
        : `${face ? '<button class="sec-main" type="button" data-mode="face">Confirmar com Face ID</button>' : ''}<label>${face ? 'Ou use a senha' : 'Senha administrativa'}<input name="password" type="password" autocomplete="current-password"></label><button class="${face ? '' : 'sec-main'}" type="submit" data-mode="password">Confirmar com senha</button>`;
      dialog.innerHTML = `<form><h2 id="secTitle">${text(title)}</h2><p>${text(description)}</p><div data-controls>${controls}</div><p class="sec-error" role="alert"></p><button type="button" data-mode="cancel">Cancelar</button></form>`;
      document.body.append(dialog);
      const error = dialog.querySelector('.sec-error');
      const buttons = dialog.querySelectorAll('button');
      let busy = false, ready = confirmed;
      const finish = value => { dialog.close(); dialog.remove(); resolve(value); };
      async function go(mode) {
        if (busy) return;
        busy = true; error.textContent = ''; buttons.forEach(item => { item.disabled = true; });
        try {
          if (!ready && mode === 'face') await ceremony('confirm');
          if (!ready && mode === 'password') {
            const input = dialog.querySelector('input'), password = input.value; input.value = '';
            if (!password) throw new Error('Digite a senha.');
            await send('/api/auth?op=confirm', { password });
          }
          if (!ready) { ready = true; dialog.querySelector('[data-controls]').innerHTML = '<p role="status">Confirmado. Enviando…</p>'; }
          finish(await run());
        } catch (failure) {
          error.textContent = friendly(failure);
          if (failure.status === 428) ready = false;
          else if (ready && !dialog.querySelector('[data-mode="go"]')) dialog.querySelector('[data-controls]').innerHTML = '<button class="sec-main" type="submit" data-mode="go">Tentar de novo</button>';
        } finally { busy = false; dialog.querySelectorAll('button').forEach(item => { item.disabled = false; }); }
      }
      dialog.addEventListener('click', event => {
        const mode = event.target.closest('button')?.dataset.mode;
        if (mode === 'cancel' && !busy) finish(null);
        if (mode === 'face') go('face');
      });
      dialog.querySelector('form').addEventListener('submit', event => { event.preventDefault(); go(ready ? 'go' : 'password'); });
      dialog.addEventListener('cancel', event => { event.preventDefault(); if (!busy) finish(null); });
      dialog.showModal();
    });
  }

  function mountLogin(form, message, onSuccess) {
    if (!supported || !form) return;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'btn btn-secondary btn-block'; button.style.marginTop = '10px'; button.textContent = 'Entrar com Face ID';
    button.addEventListener('click', async () => {
      button.disabled = true; message.textContent = '';
      try { await ceremony('login'); onSuccess(); }
      catch (error) { message.innerHTML = `<div class="notice notice-error">${text(friendly(error))}</div>`; }
      finally { button.disabled = false; }
    });
    form.append(button);
  }

  function mountSettings(root) {
    if (!root) return () => {};
    root.innerHTML = `<h2 style="margin:0 0 6px;font-size:17px">Face ID</h2><p class="page-copy">${supported ? 'Cadastre este aparelho para entrar e confirmar licenças sem digitar a senha. Seu rosto não sai do aparelho, e a senha continua valendo.' : 'Este navegador não oferece Face ID ou chave de acesso.'}</p>${supported ? '<div data-list></div><form><label class="sec-field">Nome do aparelho<input name="label" maxlength="60" placeholder="Meu iPhone"></label><label class="sec-field">Senha administrativa<input name="password" type="password" autocomplete="current-password" required></label><button class="btn btn-primary btn-block" style="margin-top:12px" type="submit">Cadastrar este aparelho</button></form><p data-status class="page-copy" role="status" aria-live="polite"></p>' : ''}`;
    if (!supported) return () => {};
    const form = root.querySelector('form'), list = root.querySelector('[data-list]'), status = root.querySelector('[data-status]');
    const take = () => { const value = form.elements.password.value; form.elements.password.value = ''; if (!value) { form.elements.password.focus(); throw new Error('Digite a senha administrativa abaixo para continuar.'); } return value; };
    async function refresh() {
      try {
        const { keys } = await call('list');
        list.innerHTML = keys.map(key => `<div class="sec-row"><span>${text(key.label)}<br><small class="muted">desde ${new Date(key.created_at).toLocaleDateString('pt-BR')}</small></span><button type="button" data-remove="${text(key.id)}">Remover</button></div>`).join('');
      } catch (error) { if (error.status !== 401) status.textContent = friendly(error); }
    }
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const button = form.querySelector('button'); button.disabled = true; status.textContent = '';
      try { await ceremony('register', { password: take(), label: form.elements.label.value }); form.reset(); status.textContent = 'Pronto. Este aparelho já entra com Face ID.'; await refresh(); }
      catch (error) { status.textContent = friendly(error); }
      finally { button.disabled = false; }
    });
    list.addEventListener('click', async event => {
      const button = event.target.closest('[data-remove]'); if (!button) return;
      button.disabled = true; status.textContent = '';
      try { await call('remove', { id: button.dataset.remove, password: take() }); status.textContent = 'Aparelho removido.'; await refresh(); }
      catch (error) { status.textContent = friendly(error); button.disabled = false; }
    });
    return refresh;
  }

  const resend = (licenseId, orderId, who) => confirmAndRun({
    title: 'Reenviar o código?', button: 'Reenviar código',
    description: `Um código novo vai para ${who}. O código anterior deixa de valer. Computadores já ativados continuam funcionando.`,
    run: () => send('/api/order-license', { action: 'resend', license_id: licenseId, ...(orderId ? { order_id: orderId } : {}) })
  });
  return { confirmAndRun, mountLogin, mountSettings, resend, send };
})();
