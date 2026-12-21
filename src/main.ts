import './style.css'
import { address as bitcoinAddress, networks, Psbt, Transaction } from 'bitcoinjs-lib'
import {
  createLocalSpendPsbt,
  createLocalWallet,
  generateMnemonic,
  selectLocalSpendPlan,
  signAndFinalizeLocalPsbt,
  signPsbtWithLocalWallet,
  summarizePsbt,
  type BitcoinNetwork,
  type LocalSpendPlan,
  type LocalWallet,
  type PsbtSummary,
  type VerifiedSpendUtxo,
} from './bitcoin'
import {
  broadcastTransaction,
  fetchAddressSnapshot,
  fetchAddressUtxos,
  fetchRawTransaction,
  fetchRecommendedFees,
  getExplorerTransactionUrl,
  type RecommendedFees,
  type WalletSnapshot,
} from './esplora'

type UnisatProvider = {
  requestAccounts(): Promise<string[]>
  getAccounts(): Promise<string[]>
  getNetwork(): Promise<string>
  switchNetwork(network: 'livenet' | 'testnet'): Promise<void>
  signMessage(message: string, type?: 'ecdsa' | 'bip322-simple'): Promise<string>
  signPsbt(
    psbtHex: string,
    options?: { autoFinalized?: boolean },
  ): Promise<string>
  sendBitcoin(
    toAddress: string,
    satoshis: number,
    options?: { feeRate: number },
  ): Promise<string>
}

type SpendQuote = {
  plan: LocalSpendPlan
  psbtBase64: string | null
  walletAddress: string
  network: BitcoinNetwork
  feeTarget: FeeTarget
  createdAt: number
}

type FeeTarget = 'fast' | 'standard' | 'economy'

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
  walletSnapshot: WalletSnapshot | null
  feeRates: RecommendedFees | null
  isRefreshing: boolean
  isQuoting: boolean
  isSending: boolean
  recipientAddress: string
  sendAmount: string
  feeTarget: FeeTarget
  spendQuote: SpendQuote | null
  sendConfirmed: boolean
  lastBroadcastTxid: string | null
  broadcastUncertain: boolean
  dataRequestId: number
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
  walletSnapshot: null,
  feeRates: null,
  isRefreshing: false,
  isQuoting: false,
  isSending: false,
  recipientAddress: '',
  sendAmount: '',
  feeTarget: 'standard',
  spendQuote: null,
  sendConfirmed: false,
  lastBroadcastTxid: null,
  broadcastUncertain: false,
  dataRequestId: 0,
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

function parseBtcToSats(value: string): number {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,8}))?$/.exec(value.trim())
  if (!match) throw new Error('Enter a Bitcoin amount with up to 8 decimal places.')
  const whole = Number(match[1])
  const fraction = Number((match[2] ?? '').padEnd(8, '0'))
  const sats = whole * 100_000_000 + fraction
  if (!Number.isSafeInteger(sats) || sats <= 0) {
    throw new Error('Enter an amount greater than zero and within the Bitcoin supply.')
  }
  return sats
}

function getFeeRate(fees: RecommendedFees, target: FeeTarget): number {
  if (target === 'fast') return fees.fastestFee
  if (target === 'economy') return fees.hourFee
  return fees.halfHourFee
}

function sameSpendPlan(first: LocalSpendPlan, second: LocalSpendPlan): boolean {
  return (
    first.recipientAddress === second.recipientAddress &&
    first.amountSats === second.amountSats &&
    first.feeRate === second.feeRate &&
    first.feeSats === second.feeSats &&
    first.changeSats === second.changeSats &&
    first.selectedUtxos.length === second.selectedUtxos.length &&
    first.selectedUtxos.every(
      (utxo, index) =>
        utxo.txid === second.selectedUtxos[index]?.txid &&
        utxo.vout === second.selectedUtxos[index]?.vout &&
        utxo.value === second.selectedUtxos[index]?.value,
    )
  )
}

async function makeSpendQuote(
  walletAddress: string,
  recipientAddress: string,
  amountSats: number,
  feeTarget: FeeTarget,
  network: BitcoinNetwork,
  localWallet: LocalWallet | null,
): Promise<{
  plan: LocalSpendPlan
  psbtBase64: string | null
  fees: RecommendedFees
}> {
  const [utxos, fees] = await Promise.all([
    fetchAddressUtxos(walletAddress, network),
    fetchRecommendedFees(network),
  ])
  const feeRate = getFeeRate(fees, feeTarget)
  const plan = selectLocalSpendPlan(
    walletAddress,
    recipientAddress,
    amountSats,
    feeRate,
    utxos.filter((utxo) => utxo.status.confirmed),
    network,
  )

  if (!localWallet) return { plan, psbtBase64: null, fees }

  const txids = [...new Set(plan.selectedUtxos.map((utxo) => utxo.txid))]
  const rawTransactions = await Promise.all(
    txids.map(async (txid) => [txid, await fetchRawTransaction(txid, network)] as const),
  )
  const rawByTxid = new Map(rawTransactions)
  const verifiedUtxos: VerifiedSpendUtxo[] = plan.selectedUtxos.map((utxo) => {
    const rawTransactionHex = rawByTxid.get(utxo.txid)
    if (!rawTransactionHex) throw new Error('A selected wallet transaction could not be loaded.')
    return { ...utxo, rawTransactionHex }
  })

  return {
    plan,
    psbtBase64: createLocalSpendPsbt(localWallet, plan, verifiedUtxos, network),
    fees,
  }
}

async function refreshWalletData(): Promise<void> {
  const address = currentAddress()
  if (!address) return
  const network = state.network
  const requestId = ++state.dataRequestId
  state.isRefreshing = true
  state.spendQuote = null
  render()

  try {
    const [snapshot, fees] = await Promise.all([
      fetchAddressSnapshot(address, network),
      fetchRecommendedFees(network),
    ])
    if (
      requestId !== state.dataRequestId ||
      address !== currentAddress() ||
      network !== state.network
    ) {
      return
    }
    state.walletSnapshot = snapshot
    state.feeRates = fees
    state.isRefreshing = false
    setStatus('Balance and fee estimates refreshed from Mempool.space.', 'success')
  } catch (error) {
    if (requestId === state.dataRequestId) state.isRefreshing = false
    throw error
  }
}

async function quoteSend(): Promise<void> {
  const walletAddress = currentAddress()
  if (!walletAddress) throw new Error('Connect or create a wallet before sending.')
  if (!state.recipientAddress.trim()) throw new Error('Enter a recipient address.')
  if (!state.feeRates) throw new Error('Refresh fee estimates before creating a quote.')

  const network = state.network
  const recipientAddress = state.recipientAddress.trim()
  const amountSats = parseBtcToSats(state.sendAmount)
  state.isQuoting = true
  state.spendQuote = null
  state.sendConfirmed = false
  render()

  try {
    const result = await makeSpendQuote(
      walletAddress,
      recipientAddress,
      amountSats,
      state.feeTarget,
      network,
      state.localWallet,
    )
    if (walletAddress !== currentAddress() || network !== state.network) {
      throw new Error('Wallet or network changed while creating the quote. Try again.')
    }
    state.feeRates = result.fees
    state.spendQuote = {
      plan: result.plan,
      psbtBase64: result.psbtBase64,
      walletAddress,
      network,
      feeTarget: state.feeTarget,
      createdAt: Date.now(),
    }
    setStatus('Review the recipient, amount, and network fee before continuing.', 'success')
  } finally {
    state.isQuoting = false
    render()
  }
}

async function submitSend(): Promise<void> {
  const quote = state.spendQuote
  const walletAddress = currentAddress()
  if (!quote || !walletAddress) throw new Error('Create a fresh transaction quote first.')
  if (!state.sendConfirmed) throw new Error('Confirm the recipient and amount before sending.')
  if (state.localWallet && !state.phraseConfirmed) {
    throw new Error('Store and confirm your recovery phrase offline before sending.')
  }
  if (Date.now() - quote.createdAt > 120_000) {
    state.spendQuote = null
    state.sendConfirmed = false
    throw new Error('This quote expired. Create and review a new quote.')
  }
  if (quote.network !== state.network || quote.walletAddress !== walletAddress) {
    throw new Error('Wallet or network changed. Create a new quote.')
  }

  state.isSending = true
  render()
  try {
    const refreshed = await makeSpendQuote(
      walletAddress,
      quote.plan.recipientAddress,
      quote.plan.amountSats,
      quote.feeTarget,
      quote.network,
      state.localWallet,
    )
    if (!sameSpendPlan(quote.plan, refreshed.plan)) {
      state.spendQuote = null
      state.sendConfirmed = false
      throw new Error('Wallet inputs or fee estimates changed. Review a new quote before sending.')
    }

    let txid: string
    if (state.localWallet) {
      if (!refreshed.psbtBase64) throw new Error('Could not rebuild the local transaction.')
      const transactionHex = signAndFinalizeLocalPsbt(
        refreshed.psbtBase64,
        quote.network,
        state.localWallet,
      )
      const expectedTxid = Transaction.fromHex(transactionHex).getId()
      state.lastBroadcastTxid = expectedTxid
      state.broadcastUncertain = true
      setStatus(`Broadcasting transaction ${expectedTxid.slice(0, 12)}…`, 'info')
      try {
        txid = await broadcastTransaction(transactionHex, quote.network)
        if (txid.toLowerCase() !== expectedTxid.toLowerCase()) {
          throw new Error('The broadcast service returned a different transaction ID.')
        }
      } catch (error) {
        throw new Error(
          `Broadcast was not confirmed. Check transaction ${expectedTxid} before retrying. ${error instanceof Error ? error.message : ''}`,
        )
      }
      state.broadcastUncertain = false
    } else {
      const provider = await assertConnectedUniSat()
      txid = await provider.sendBitcoin(
        quote.plan.recipientAddress,
        quote.plan.amountSats,
        { feeRate: quote.plan.feeRate },
      )
      if (!/^[a-f0-9]{64}$/i.test(txid)) {
        throw new Error('UniSat returned an invalid transaction ID.')
      }
      state.broadcastUncertain = false
      state.lastBroadcastTxid = txid
    }

    state.spendQuote = null
    state.sendConfirmed = false
    state.sendAmount = ''
    setStatus(`Transaction ${txid} was accepted for broadcast.`, 'success')
    try {
      await refreshWalletData()
    } catch (error) {
      setStatus(
        `Transaction ${txid} was accepted, but balance refresh failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        'error',
      )
    }
  } finally {
    state.isSending = false
    render()
  }
}

function renderActivity(): string {
  const activity = state.walletSnapshot?.activity.slice(0, 8) ?? []
  if (activity.length === 0) {
    return `<p class="empty-activity">${state.walletSnapshot ? 'No transactions found for this address.' : 'Refresh the wallet to load recent activity.'}</p>`
  }
  return activity
    .map((transaction) => {
      const direction =
        transaction.deltaSats > 0
          ? 'Received'
          : transaction.deltaSats < 0
            ? 'Sent'
            : 'Self transfer'
      const amount =
        transaction.deltaSats === 0
          ? '—'
          : `${transaction.deltaSats > 0 ? '+' : '−'}${formatBtc(Math.abs(transaction.deltaSats))} BTC`
      const date = transaction.blockTime
        ? new Date(transaction.blockTime * 1000).toLocaleDateString()
        : 'Pending'
      return `
        <a class="activity-row" href="${getExplorerTransactionUrl(transaction.txid, state.network)}" target="_blank" rel="noopener noreferrer">
          <span class="activity-direction">${direction}<small>${date} · ${transaction.confirmed ? 'Confirmed' : 'Unconfirmed'}</small></span>
          <strong class="${transaction.deltaSats > 0 ? 'amount-positive' : ''}">${amount}</strong>
        </a>`
    })
    .join('')
}

function renderSpendQuote(): string {
  const quote = state.spendQuote
  if (!quote) return ''
  const plan = quote.plan
  const isLocal = Boolean(state.localWallet)
  return `
    <div class="send-review" id="send-review">
      <div class="review-heading"><span class="eyebrow">Confirm transaction</span><span>${isLocal ? `${plan.selectedUtxos.length} input${plan.selectedUtxos.length === 1 ? '' : 's'}` : 'UniSat wallet estimate'}</span></div>
      <div class="send-review-row"><span>To</span><code>${escapeHtml(plan.recipientAddress)}</code></div>
      <div class="send-review-row"><span>Amount</span><strong>${formatBtc(plan.amountSats)} BTC</strong></div>
      ${isLocal && plan.changeSats > 0 ? `<div class="send-review-row"><span>Change to your wallet</span><strong>${formatBtc(plan.changeSats)} BTC</strong></div>` : ''}
      <div class="send-review-row"><span>Estimated network fee</span><strong>${formatBtc(plan.feeSats)} BTC</strong></div>
      <div class="send-review-row"><span>Fee rate</span><strong>${plan.feeRate} sat/vB · ~${plan.estimatedVbytes} vB</strong></div>
      <p class="helper">${isLocal ? 'Check the destination and fee. Broadcasting sends this transaction to the Bitcoin network.' : 'Estimate only: UniSat chooses its inputs and change. Its final confirmation is authoritative.'} Quote expires in 2 minutes.</p>
      <label class="confirm-check"><input id="confirm-send" type="checkbox" /> I verified the recipient and amount.</label>
      <button class="button button-primary button-full" id="send-now" type="button" disabled>${isLocal ? 'Sign & broadcast' : 'Continue in UniSat'}</button>
    </div>`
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
  const balancePanel = state.walletSnapshot
    ? `
      <div class="balance-grid">
        <div><span>Confirmed</span><strong>${formatBtc(state.walletSnapshot.confirmedSats)} BTC</strong></div>
        <div><span>Unconfirmed</span><strong>${formatBtc(state.walletSnapshot.unconfirmedSats)} BTC</strong></div>
      </div>`
    : `<p class="balance-placeholder">${state.isRefreshing ? 'Loading live Bitcoin data…' : 'Refresh to load your live balance.'}</p>`
  const receiveCard = address
    ? `
      <section class="card wallet-card">
        <div class="card-topline"><span class="eyebrow">Your Bitcoin address</span><span class="network-pill">${networkLabel}</span></div>
        <div class="address">${escapeHtml(address)}</div>
        <div class="wallet-actions">
          <button class="button button-primary" id="copy-address" type="button">Copy address</button>
          <button class="button button-quiet" id="refresh-wallet" type="button" ${state.isRefreshing || state.isSending ? 'disabled' : ''}>${state.isRefreshing ? 'Refreshing…' : 'Refresh balance'}</button>
          <button class="button button-quiet" id="disconnect" type="button" ${state.isSending ? 'disabled' : ''}>${state.localWallet ? 'Forget local wallet' : 'Disconnect'}</button>
        </div>
        <div class="wallet-meta"><span>Connected via</span><strong>${walletLabel}</strong></div>
        ${balancePanel}
        <p class="privacy-note">Live balance and activity use Mempool.space. Its service receives this address and your IP address.</p>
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

  const sendCard = address
    ? `
      <section class="card send-card">
        <div class="section-title"><div><span class="eyebrow">ON-CHAIN SEND</span><h2>Send bitcoin</h2></div><span class="step-number">03</span></div>
        <p>Build and review a transaction using confirmed funds. Local wallets sign here; UniSat opens its own confirmation.</p>
        <label for="recipient-address">Recipient address</label>
        <input id="recipient-address" class="text-input" inputmode="text" autocomplete="off" spellcheck="false" placeholder="bc1… or tb1…" value="${escapeHtml(state.recipientAddress)}" ${state.isSending || state.isQuoting ? 'disabled' : ''} />
        <label for="send-amount">Amount (BTC)</label>
        <input id="send-amount" class="text-input" inputmode="decimal" autocomplete="off" placeholder="0.00100000" value="${escapeHtml(state.sendAmount)}" ${state.isSending || state.isQuoting ? 'disabled' : ''} />
        <label for="fee-target">Fee priority</label>
        <select id="fee-target" class="fee-select" ${state.isSending || state.isQuoting ? 'disabled' : ''}>
          <option value="fast" ${state.feeTarget === 'fast' ? 'selected' : ''}>Fast · ${state.feeRates?.fastestFee ?? '—'} sat/vB</option>
          <option value="standard" ${state.feeTarget === 'standard' ? 'selected' : ''}>Standard · ${state.feeRates?.halfHourFee ?? '—'} sat/vB</option>
          <option value="economy" ${state.feeTarget === 'economy' ? 'selected' : ''}>Economy · ${state.feeRates?.hourFee ?? '—'} sat/vB</option>
        </select>
        <button class="button button-quiet button-full" id="quote-send" type="button" ${state.isQuoting || state.isSending ? 'disabled' : ''}>${state.isQuoting ? 'Fetching UTXOs and fees…' : 'Estimate & review'}</button>
        ${renderSpendQuote()}
        ${state.lastBroadcastTxid ? `<div class="notice ${state.broadcastUncertain ? 'notice-error' : 'notice-success'}"><strong>${state.broadcastUncertain ? 'Broadcast status unknown — check before retrying' : 'Transaction broadcast'}</strong><p><a href="${getExplorerTransactionUrl(state.lastBroadcastTxid, state.network)}" target="_blank" rel="noopener noreferrer">Check transaction ${escapeHtml(state.lastBroadcastTxid.slice(0, 12))}…</a></p></div>` : ''}
      </section>`
    : ''
  const activityCard = address
    ? `
      <section class="card activity-card">
        <div class="section-title"><div><span class="eyebrow">ON-CHAIN ACTIVITY</span><h2>Recent transactions</h2></div></div>
        ${renderActivity()}
      </section>`
    : ''

  app!.innerHTML = `
    <header class="topbar">
      <a class="brand" href="#" aria-label="Lobster Wallet home"><span class="brand-mark">🦞</span><span>Lobster<span class="brand-light">Wallet</span></span></a>
      <div class="topbar-right">
        <label class="network-select-label" for="network-select">Network</label>
        <select id="network-select" aria-label="Bitcoin network" ${state.isSending || state.isQuoting ? 'disabled' : ''}>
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
          ${sendCard}
          ${activityCard}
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
              <li><span>✓</span> No wallet backend or key upload</li>
              <li><span>✓</span> Review before signing or broadcasting</li>
            </ul>
            <p class="helper">Use a secure, trusted device. For meaningful funds, choose a hardware wallet and independently verify every transaction.</p>
          </section>
        </aside>
      </div>
    </main>
    <footer><span>LOBSTER WALLET · SELF-CUSTODY</span><span>${networkLabel} · ESPLORA VIA MEMPOOL.SPACE</span></footer>`

  const psbtInput = document.querySelector<HTMLTextAreaElement>('#psbt-input')
  psbtInput?.addEventListener('input', () => {
    state.psbtText = psbtInput.value
  })
  const messageInput = document.querySelector<HTMLTextAreaElement>('#message-input')
  messageInput?.addEventListener('input', () => {
    state.message = messageInput.value
  })
  const recipientInput = document.querySelector<HTMLInputElement>('#recipient-address')
  recipientInput?.addEventListener('input', () => {
    state.recipientAddress = recipientInput.value
    state.spendQuote = null
    state.sendConfirmed = false
    document.querySelector('#send-review')?.remove()
  })
  const amountInput = document.querySelector<HTMLInputElement>('#send-amount')
  amountInput?.addEventListener('input', () => {
    state.sendAmount = amountInput.value
    state.spendQuote = null
    state.sendConfirmed = false
    document.querySelector('#send-review')?.remove()
  })
  document.querySelector<HTMLSelectElement>('#fee-target')?.addEventListener('change', (event) => {
    state.feeTarget = (event.currentTarget as HTMLSelectElement).value as FeeTarget
    state.spendQuote = null
    state.sendConfirmed = false
    render()
  })
  document.querySelector<HTMLInputElement>('#confirm-send')?.addEventListener('change', (event) => {
    state.sendConfirmed = (event.currentTarget as HTMLInputElement).checked
    const button = document.querySelector<HTMLButtonElement>('#send-now')
    if (button) button.disabled = !state.sendConfirmed || state.isSending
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
  state.walletSnapshot = null
  state.feeRates = null
  state.spendQuote = null
  state.lastBroadcastTxid = null
  state.broadcastUncertain = false
  state.signedPsbt = null
  setStatus(`Local wallet ready on ${state.network}. Your recovery phrase is visible below.`, 'success')
  await refreshWalletData()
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
  if ((await window.unisat.getNetwork()) !== expectedNetwork) {
    throw new Error('UniSat did not switch to the selected Bitcoin network.')
  }
  const accounts = await window.unisat.requestAccounts()
  if (accounts.length === 0) throw new Error('UniSat did not return an account.')

  const account = accounts[0]!
  const bitcoinNetwork = state.network === 'mainnet' ? networks.bitcoin : networks.testnet
  bitcoinAddress.toOutputScript(account, bitcoinNetwork)
  state.externalAddress = account
  state.localWallet = null
  state.mnemonic = null
  state.walletSnapshot = null
  state.feeRates = null
  state.spendQuote = null
  state.lastBroadcastTxid = null
  state.broadcastUncertain = false
  state.signedPsbt = null
  setStatus(`Connected to UniSat on ${state.network}.`, 'success')
  await refreshWalletData()
}

async function assertConnectedUniSat(): Promise<UnisatProvider> {
  const provider = window.unisat
  if (!provider || !state.externalAddress) throw new Error('Connect UniSat first.')
  const expectedNetwork = state.network === 'mainnet' ? 'livenet' : 'testnet'
  const [network, accounts] = await Promise.all([
    provider.getNetwork(),
    provider.getAccounts(),
  ])
  if (network !== expectedNetwork) {
    throw new Error('UniSat network changed. Reconnect it to the selected network.')
  }
  if (accounts[0] !== state.externalAddress) {
    throw new Error('UniSat account changed. Reconnect the wallet before continuing.')
  }
  return provider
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
  const provider = await assertConnectedUniSat()
  const psbt = Psbt.fromBase64(state.psbtText.trim())
  const signedHex = await provider.signPsbt(psbt.toHex(), { autoFinalized: false })
  state.signedPsbt = Psbt.fromHex(signedHex).toBase64()
  setStatus('UniSat signed the PSBT. Review it again before using it.', 'success')
}

async function signMessage(): Promise<void> {
  if (!window.unisat || !state.externalAddress) throw new Error('Connect UniSat to sign a message.')
  if (!state.message.trim()) throw new Error('Enter a message to sign.')
  const provider = await assertConnectedUniSat()
  state.messageSignature = await provider.signMessage(state.message, 'bip322-simple')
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
      case 'refresh-wallet':
        await refreshWalletData()
        break
      case 'quote-send':
        await quoteSend()
        break
      case 'send-now':
        await submitSend()
        break
      case 'disconnect':
        if (state.localWallet && !state.phraseConfirmed && !window.confirm('You have not confirmed storing your recovery phrase. Forget this wallet anyway?')) break
        state.localWallet = null
        state.mnemonic = null
        state.phraseConfirmed = false
        state.externalAddress = null
        state.walletSnapshot = null
        state.feeRates = null
        state.spendQuote = null
        state.isRefreshing = false
        state.dataRequestId += 1
        state.lastBroadcastTxid = null
        state.broadcastUncertain = false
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
  state.walletSnapshot = null
  state.feeRates = null
  state.spendQuote = null
  state.sendConfirmed = false
  state.isRefreshing = false
  state.dataRequestId += 1
  state.lastBroadcastTxid = null
  state.broadcastUncertain = false
  if (state.mnemonic) {
    void loadLocalWallet(state.mnemonic).catch((error: unknown) => {
      setStatus(error instanceof Error ? error.message : 'Could not switch wallet network.', 'error')
    })
  } else {
    setStatus(`Network changed to ${newNetwork}. Reconnect your installed wallet.`, 'info')
  }
})

render()
