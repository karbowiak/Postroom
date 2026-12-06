const title = document.querySelector('#title')
const notes = document.querySelector('#notes')
const status = document.querySelector('#status')
const install = document.querySelector('#install')
const later = document.querySelector('#later')
const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args)

let release
void invoke('pending_update')
  .then(result => {
    if (!result) return
    release = result
    title.textContent = `Postroom ${release.version} is available`
    notes.textContent = release.notes.replace(/^#{1,6}\s+/gm, '').trim() || 'The release has no notes.'
    install.disabled = false
  })
  .catch(() => {
    status.dataset.error = ''
    status.textContent = 'Could not load the release information.'
  })

later.addEventListener('click', () => void invoke('dismiss_update'))
install.addEventListener('click', async () => {
  if (!release || install.disabled) return
  install.disabled = true
  later.disabled = true
  delete status.dataset.error
  status.textContent = 'Downloading and verifying the update…'
  try {
    await invoke('install_update', { version: release.version })
    status.textContent = 'Restarting Postroom…'
  } catch (error) {
    status.dataset.error = ''
    status.textContent = typeof error === 'string' ? error : 'Could not install this update. Try again.'
    install.disabled = false
    later.disabled = false
  }
})
