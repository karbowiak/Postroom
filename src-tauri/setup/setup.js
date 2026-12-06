const form = document.querySelector('form')
const address = document.querySelector('#address')
const allowHttp = document.querySelector('#allow-http')
const button = document.querySelector('button')
const status = document.querySelector('#status')

const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args)
void invoke('saved_server').then(current => {
  if (!current || address.value) return
  address.value = current
  allowHttp.checked = current.startsWith('http:')
})

form.addEventListener('submit', async event => {
  event.preventDefault()
  button.disabled = true
  delete status.dataset.error
  status.textContent = 'Checking server…'
  try {
    await invoke('connect_server', { address: address.value.trim(), allowHttp: allowHttp.checked })
    status.textContent = 'Opening Postroom…'
  } catch (error) {
    status.dataset.error = ''
    status.textContent = typeof error === 'string' ? error : 'Could not open this server. Try again.'
    button.disabled = false
  }
})
