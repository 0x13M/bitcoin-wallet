import './style.css'
import { Psbt } from 'bitcoinjs-lib'
import {
  createLocalWallet,
  generateMnemonic,
  signPsbtWithLocalWallet,
  summarizePsbt,
  type BitcoinNetwork,
  type LocalWallet,
  type PsbtSummary,
} from './bitcoin'

type UnisatProvider = {
  requestAccounts(): Promise<string[]>
  getNetwork(): Promise<string>
  switchNetwork(network: 'livenet' | 'testnet'): Promise<void>
  signMessage(message: string, type?: 'ecdsa' | 'bip322-simple'): Promise<string>
  signPsbt(
    psbtHex: string,
    options?: { autoFinalized?: boolean },
  ): Promise<string>
}

declare global {
  interface Window {
    unisat?: UnisatProvider
  }
}

const app = document.querySelector<HTMLDivElement>('#app')
if (!app) throw new Error('Wallet app root was not found.')

const state: {
  network: BitcoinNetwork
  localWallet: LocalWallet | null
  mnemonic: string | null
  phraseConfirmed: boolean
  phraseRevealed: boolean
  externalAddress: string | null
  psbtText: string
  psbtSummary: PsbtSummary | null
  psbtError: string | null
  signedPsbt: string | null
  message: string
  messageSignature: string | null
  status: string
  statusKind: 'info' | 'error' | 'success'
} = {
  network: 'testnet',
  localWallet: null,
  mnemonic: null,
  phraseConfirmed: false,
  phraseRevealed: true,
  externalAddress: null,
  psbtText: '',
  psbtSummary: null,
  psbtError: null,
  signedPsbt: null,
  message: '',
  messageSignature: null,
  status: 'Start with a wallet you control, or connect an installed wallet.',
  statusKind: 'info',
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }
    return entities[character]!
  })
}

function formatBtc(sats: number): string {
  return (sats / 100_000_000).toFixed(8)
}

function setStatus(
  message: string,
  kind: 'info' | 'error' | 'success' = 'info',
): void {
  state.status = message
  state.statusKind = kind
  render()
}

function currentAddress(): string | null {
  return state.localWallet?.address ?? state.externalAddress
}

function renderPsbtReview(): string {
  if (state.psbtError) {
    return `<div class="notice notice-error" role="alert">${escapeHtml(state.psbtError)}</div>`
  }
  if (!state.psbtSummary) return ''

  const outputs = state.psbtSummary.outputs
    .map(
      (output, index) => `
        <div class="review-row">
          <div><span class="eyebrow">Output ${index + 1}</span><code>${escapeHtml(output.address)}</code></div>
          <strong>${formatBtc(output.sats)} <small>BTC</small></strong>
        </div>`,
    )
    .join('')
  const fee =
    state.psbtSummary.feeSats === null
      ? 'Fee unknown — input values are missing'
      : `${formatBtc(state.psbtSummary.feeSats)} BTC`

  return `
    <div class="review-card">
      <div class="review-heading"><span class="eyebrow">Transaction review</span><span>${state.psbtSummary.inputCount} input${state.psbtSummary.inputCount === 1 ? '' : 's'}</span></div>
      ${outputs}
      <div class="review-row review-fee"><span>Network fee</span><strong>${fee}</strong></div>
      <label class="confirm-check"><input id="confirm-psbt" type="checkbox" /> I have checked every recipient and amount in my wallet.</label>
      <div class="button-row">
        <button class="button button-primary" id="sign-psbt" type="button" disabled>Sign PSBT</button>
        <button class="button button-quiet" id="wallet-sign-psbt" type="button" ${state.externalAddress ? '' : 'disabled'}>Sign with connected wallet</button>
      </div>
      <p class="helper">Fee uses input values supplied in the PSBT and is not independently verified. This app only adds signatures; it never finalizes or broadcasts.</p>
    </div>`
}

function renderSignedPsbt(): string {
  if (!state.signedPsbt) return ''
  return `
    <div class="notice notice-success">
      <strong>Signature added</strong>
      <p>Review the signed PSBT again in your wallet before using it. It has not been broadcast.</p>
      <textarea class="result-text" id="signed-psbt-result" readonly aria-label="Signed PSBT">${escapeHtml(state.signedPsbt)}</textarea>
      <div class="button-row">
        <button class="button button-quiet" id="copy-signed-psbt" type="button">Copy signed PSBT</button>
        <button class="button button-quiet" id="download-signed-psbt" type="button">Download PSBT</button>
      </div>
    </div>`
}

function render(): void {
  const address = currentAddress()
  const networkLabel = state.network === 'mainnet' ? 'Mainnet' : 'Testnet'
  const walletLabel = state.localWallet ? 'Local key' : state.externalAddress ? 'UniSat' : 'Not connected'
  const receiveCard = address
    ? `
      <section class="card wallet-card">
        <div class="card-topline"><span class="eyebrow">Your Bitcoin address</span><span class="network-pill">${networkLabel}</span></div>
        <div class="address">${escapeHtml(address)}</div>
        <div class="wallet-actions">
          <button class="button button-primary" id="copy-address" type="button">Copy address</button>
          <button class="button button-quiet" id="disconnect" type="button">${state.localWallet ? 'Forget local wallet' : 'Disconnect'}</button>
        </div>
        <div class="wallet-meta"><span>Connected via</span><strong>${walletLabel}</strong></div>
      </section>`
    : `
      <section class="card wallet-card connect-card">
        <span class="eyebrow">Get started</span>
        <h2>Choose your wallet</h2>
        <p>Generate a recovery phrase for a local, non-custodial wallet, restore an existing phrase, or connect UniSat.</p>
        <div class="button-row">
          <button class="button button-primary" id="generate-wallet" type="button">Create local wallet</button>
          <button class="button button-quiet" id="connect-wallet" type="button">Connect UniSat</button>
        </div>
        <button class="text-button" id="show-restore" type="button">Restore from a recovery phrase</button>
        <div class="restore-area" id="restore-area" hidden>
          <label for="recovery-phrase">Recovery phrase</label>
          <textarea id="recovery-phrase" autocomplete="off" spellcheck="false" placeholder="Enter your 12 or 24 words"></textarea>
          <button class="button button-quiet" id="restore-wallet" type="button">Restore wallet</button>
        </div>
      </section>`

  const phrasePanel =
    state.mnemonic && state.localWallet
      ? `
        <section class="card phrase-card">
          <div class="card-topline"><span class="eyebrow">Recovery phrase</span><span class="warning-tag">Never share it</span></div>
          <p>Your phrase is held in memory only. It is not uploaded or saved in this browser.</p>
          <div class="phrase-box ${state.phraseRevealed ? '' : 'phrase-hidden'}">${state.phraseRevealed ? escapeHtml(state.mnemonic) : '•••••• •••••• •••••• •••••• •••••• •••••• •••••• •••••• •••••• •••••• •••••• ••••••'}</div>
          <div class="phrase-actions">
            <button class="text-button" id="toggle-phrase" type="button">${state.phraseRevealed ? 'Hide phrase' : 'Reveal phrase'}</button>
            <label class="confirm-check"><input id="confirm-phrase" type="checkbox" ${state.phraseConfirmed ? 'checked' : ''} /> I have stored this phrase offline.</label>
          </div>
          <p class="helper">Anyone who sees this phrase can take the funds. Do not screenshot it or enter it into a website.</p>
        </section>`
      : ''

  const messageResult = state.messageSignature
    ? `<div class="notice notice-success"><strong>Message signature</strong><textarea class="result-text" readonly aria-label="Message signature">${escapeHtml(state.messageSignature)}</textarea><button class="button button-quiet" id="copy-message-signature" type="button">Copy signature</button></div>`
    : ''

  app!.innerHTML = `
    <header class="topbar">
      <a class="brand" href="#" aria-label="Lobster Wallet home"><span class="brand-mark">🦞</span><span>Lobster<span class="brand-light">Wallet</span></span></a>
      <div class="topbar-right">
        <label class="network-select-label" for="network-select">Network</label>
        <select id="network-select" aria-label="Bitcoin network">
          <option value="testnet" ${state.network === 'testnet' ? 'selected' : ''}>Testnet</option>
          <option value="mainnet" ${state.network === 'mainnet' ? 'selected' : ''}>Mainnet</option>
        </select>
        <span class="status-dot" aria-hidden="true"></span>
        <span class="topbar-status">${walletLabel}</span>
      </div>
    </header>

    <main>
      <section class="hero">
        <div>
          <p class="eyebrow">SELF-CUSTODY, SIMPLIFIED</p>
          <h1>Your keys.<br /><span>Your call.</span></h1>
          <p class="hero-copy">A Bitcoin wallet that runs in your browser. Create a local wallet, connect UniSat, and review before you sign.</p>
        </div>
        <div class="hero-art" aria-hidden="true"><div class="coin">₿</div><span class="spark spark-one">✦</span><span class="spark spark-two">✳</span><span class="art-caption">NOT YOUR KEYS<br />NOT YOUR COINS</span></div>
      </section>

      <div class="status-banner status-${state.statusKind}" role="status"><span class="status-icon">${state.statusKind === 'error' ? '!' : state.statusKind === 'success' ? '✓' : 'i'}</span>${escapeHtml(state.status)}</div>

      ${state.network === 'mainnet' ? '<div class="mainnet-warning"><strong>Mainnet is live.</strong> Only sign transactions you fully understand. This software has not been independently audited.</div>' : ''}

      <div class="dashboard-grid">
        <div class="left-column">
          ${receiveCard}
          ${phrasePanel}
          <section class="card sign-card">
            <div class="section-title"><div><span class="eyebrow">TRANSACTION SIGNING</span><h2>Review a PSBT</h2></div><span class="step-number">01</span></div>
            <p>Paste a base64 PSBT to inspect recipients and amounts before signing. Signing does not send bitcoin.</p>
            <label for="psbt-input">Partially Signed Bitcoin Transaction</label>
            <textarea id="psbt-input" class="psbt-input" spellcheck="false" placeholder="cHNidP8B…">${escapeHtml(state.psbtText)}</textarea>
            <div class="button-row"><button class="button button-quiet" id="review-psbt" type="button">Review transaction</button><button class="button button-quiet" id="clear-psbt" type="button">Clear</button></div>
            ${renderPsbtReview()}
            ${renderSignedPsbt()}
          </section>
        </div>

        <aside class="right-column">
          <section class="card message-card">
            <div class="section-title"><div><span class="eyebrow">MESSAGE SIGNING</span><h2>Prove control</h2></div><span class="step-number">02</span></div>
            <p>Sign a plain-text message with the connected UniSat wallet. No transaction is created.</p>
            <label for="message-input">Message</label>
            <textarea id="message-input" placeholder="Type a message to sign…">${escapeHtml(state.message)}</textarea>
            <button class="button button-primary button-full" id="sign-message" type="button" ${state.externalAddress ? '' : 'disabled'}>Sign message with UniSat</button>
            ${messageResult}
          </section>

          <section class="card safety-card">
            <span class="safety-icon">✳</span>
            <h2>Built for careful signing</h2>
            <ul>
              <li><span>✓</span> Keys stay in this browser session</li>
              <li><span>✓</span> No server, tracking, or broadcast</li>
              <li><span>✓</span> Review outputs before signing</li>
            </ul>
            <p class="helper">Use a secure, trusted device. For meaningful funds, choose a hardware wallet and independently verify every transaction.</p>
          </section>
        </aside>
      </div>
    </main>
    <footer><span>LOBSTER WALLET · OPEN SOURCE SELF-CUSTODY</span><span>${networkLabel} · NO BROADCASTING</span></footer>`

  const psbtInput = document.querySelector<HTMLTextAreaElement>('#psbt-input')
  psbtInput?.addEventListener('input', () => {
    state.psbtText = psbtInput.value
  })
  const messageInput = document.querySelector<HTMLTextAreaElement>('#message-input')
  messageInput?.addEventListener('input', () => {
    state.message = messageInput.value
  })
  document.querySelector<HTMLInputElement>('#confirm-psbt')?.addEventListener('change', (event) => {
    const button = document.querySelector<HTMLButtonElement>('#sign-psbt')
    if (button) button.disabled = !(event.currentTarget as HTMLInputElement).checked
  })
  document.querySelector<HTMLInputElement>('#confirm-phrase')?.addEventListener('change', (event) => {
    state.phraseConfirmed = (event.currentTarget as HTMLInputElement).checked
  })
}

async function loadLocalWallet(mnemonic: string): Promise<void> {
  const wallet = await createLocalWallet(mnemonic, state.network)
  state.localWallet = wallet
  state.mnemonic = mnemonic.trim().toLowerCase().replace(/\s+/g, ' ')
  state.phraseConfirmed = false
  state.phraseRevealed = true
  state.externalAddress = null
  state.signedPsbt = null
  setStatus(`Local wallet ready on ${state.network}. Your recovery phrase is visible below.`, 'success')
}

async function connectWallet(): Promise<void> {
  if (!window.unisat) {
    setStatus('UniSat was not found. Install the UniSat browser extension, then reconnect.', 'error')
    return
  }

  const expectedNetwork = state.network === 'mainnet' ? 'livenet' : 'testnet'
  const providerNetwork = await window.unisat.getNetwork()
  if (providerNetwork !== expectedNetwork) {
    await window.unisat.switchNetwork(expectedNetwork)
  }
  const accounts = await window.unisat.requestAccounts()
  if (accounts.length === 0) throw new Error('UniSat did not return an account.')

  state.externalAddress = accounts[0]!
  state.localWallet = null
  state.mnemonic = null
  state.signedPsbt = null
  setStatus(`Connected to UniSat on ${state.network}.`, 'success')
}

function reviewPsbt(): void {
  state.signedPsbt = null
  state.psbtError = null
  try {
    if (!state.psbtText.trim()) throw new Error('Paste a base64 PSBT to review.')
    state.psbtSummary = summarizePsbt(state.psbtText, state.network)
    if (state.psbtSummary.outputs.length === 0) throw new Error('This PSBT has no outputs.')
    setStatus('Review every recipient and amount below before signing.', 'info')
  } catch (error) {
    state.psbtSummary = null
    state.psbtError = error instanceof Error ? error.message : 'Could not read this PSBT.'
    setStatus('This PSBT could not be reviewed.', 'error')
  }
}

async function signLocalPsbt(): Promise<void> {
  if (!state.localWallet || !state.psbtSummary || !state.psbtText) {
    throw new Error('Create or restore a local wallet and review a PSBT first.')
  }
  if (!state.phraseConfirmed) {
    throw new Error('Confirm that you stored the recovery phrase offline before signing.')
  }
  if (state.psbtSummary.feeSats === null) {
    throw new Error('Cannot safely review the fee because input values are missing.')
  }
  state.signedPsbt = signPsbtWithLocalWallet(state.psbtText, state.network, state.localWallet)
  setStatus('PSBT signed locally. Review it again before using it.', 'success')
}

async function signExternalPsbt(): Promise<void> {
  if (!window.unisat || !state.externalAddress || !state.psbtText || !state.psbtSummary) {
    throw new Error('Connect UniSat and review the PSBT first.')
  }
  if (state.psbtSummary.feeSats === null) {
    throw new Error('Cannot safely review the fee because input values are missing.')
  }
  const psbt = Psbt.fromBase64(state.psbtText.trim())
  const signedHex = await window.unisat.signPsbt(psbt.toHex(), { autoFinalized: false })
  state.signedPsbt = Psbt.fromHex(signedHex).toBase64()
  setStatus('UniSat signed the PSBT. Review it again before using it.', 'success')
}

async function signMessage(): Promise<void> {
  if (!window.unisat || !state.externalAddress) throw new Error('Connect UniSat to sign a message.')
  if (!state.message.trim()) throw new Error('Enter a message to sign.')
  state.messageSignature = await window.unisat.signMessage(state.message, 'bip322-simple')
  setStatus('Message signed by UniSat. No transaction was created.', 'success')
}

async function handleClick(event: Event): Promise<void> {
  const target = event.target
  if (!(target instanceof Element)) return
  const button = target.closest<HTMLButtonElement>('button')
  if (!button) return

  try {
    switch (button.id) {
      case 'generate-wallet':
        await loadLocalWallet(generateMnemonic())
        break
      case 'connect-wallet':
        await connectWallet()
        break
      case 'show-restore': {
        const area = document.querySelector<HTMLElement>('#restore-area')
        if (area) area.hidden = !area.hidden
        break
      }
      case 'restore-wallet': {
        const phrase = document.querySelector<HTMLTextAreaElement>('#recovery-phrase')?.value ?? ''
        await loadLocalWallet(phrase)
        break
      }
      case 'copy-address': {
        const address = currentAddress()
        if (!address) throw new Error('There is no connected wallet address.')
        await navigator.clipboard.writeText(address)
        setStatus('Address copied to clipboard.', 'success')
        break
      }
      case 'disconnect':
        if (state.localWallet && !state.phraseConfirmed && !window.confirm('You have not confirmed storing your recovery phrase. Forget this wallet anyway?')) break
        state.localWallet = null
        state.mnemonic = null
        state.phraseConfirmed = false
        state.externalAddress = null
        setStatus('Wallet disconnected. Any local key was removed from app memory.')
        break
      case 'toggle-phrase':
        state.phraseRevealed = !state.phraseRevealed
        render()
        break
      case 'review-psbt':
        reviewPsbt()
        break
      case 'clear-psbt':
        state.psbtText = ''
        state.psbtSummary = null
        state.psbtError = null
        state.signedPsbt = null
        render()
        break
      case 'sign-psbt':
        await signLocalPsbt()
        break
      case 'wallet-sign-psbt':
        await signExternalPsbt()
        break
      case 'sign-message':
        await signMessage()
        break
      case 'copy-signed-psbt':
        if (!state.signedPsbt) throw new Error('There is no signed PSBT to copy.')
        await navigator.clipboard.writeText(state.signedPsbt)
        setStatus('Signed PSBT copied. It has not been broadcast.', 'success')
        break
      case 'download-signed-psbt': {
        if (!state.signedPsbt) throw new Error('There is no signed PSBT to download.')
        const file = new Blob([state.signedPsbt], { type: 'text/plain' })
        const url = URL.createObjectURL(file)
        const link = document.createElement('a')
        link.href = url
        link.download = 'signed-transaction.psbt'
        link.click()
        URL.revokeObjectURL(url)
        break
      }
      case 'copy-message-signature':
        if (!state.messageSignature) throw new Error('There is no message signature to copy.')
        await navigator.clipboard.writeText(state.messageSignature)
        setStatus('Message signature copied.', 'success')
        break
      default:
        return
    }
  } catch (error) {
    setStatus(error instanceof Error ? error.message : 'The wallet request failed.', 'error')
  }
}

app.addEventListener('click', (event) => {
  void handleClick(event)
})

app.addEventListener('change', (event) => {
  const target = event.target
  if (!(target instanceof HTMLSelectElement) || target.id !== 'network-select') return
  const newNetwork = target.value as BitcoinNetwork
  if (newNetwork === state.network) return
  if (newNetwork === 'mainnet' && !window.confirm('Mainnet uses real bitcoin. Continue?')) {
    render()
    return
  }
  state.network = newNetwork
  state.psbtSummary = null
  state.psbtError = null
  state.signedPsbt = null
  state.externalAddress = null
  if (state.mnemonic) {
    void loadLocalWallet(state.mnemonic).catch((error: unknown) => {
      setStatus(error instanceof Error ? error.message : 'Could not switch wallet network.', 'error')
    })
  } else {
    setStatus(`Network changed to ${newNetwork}. Reconnect your installed wallet.`, 'info')
  }
})

render()
