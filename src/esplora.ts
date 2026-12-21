import type { BitcoinNetwork } from './bitcoin'

export type EsploraUtxo = {
  txid: string
  vout: number
  value: number
  status: { confirmed: boolean }
}

export type EsploraTransaction = {
  txid: string
  fee?: number
  status: { confirmed: boolean; block_time?: number }
  vin: Array<{ prevout?: { scriptpubkey_address?: string; value: number } }>
  vout: Array<{ scriptpubkey_address?: string; value: number }>
}

export type RecommendedFees = {
  fastestFee: number
  halfHourFee: number
  hourFee: number
}

export type WalletActivity = {
  txid: string
  deltaSats: number
  confirmed: boolean
  blockTime: number | null
}

export type WalletSnapshot = {
  confirmedSats: number
  unconfirmedSats: number
  utxos: EsploraUtxo[]
  activity: WalletActivity[]
}

const API_BASE: Record<BitcoinNetwork, string> = {
  mainnet: 'https://mempool.space/api',
  testnet: 'https://mempool.space/testnet/api',
}

async function requestText(
  path: string,
  network: BitcoinNetwork,
  init?: RequestInit,
): Promise<string> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15_000)
  try {
    const response = await fetch(`${API_BASE[network]}${path}`, {
      ...init,
      signal: controller.signal,
      headers: { ...init?.headers, Accept: 'application/json' },
    })
    const body = await response.text()
    if (!response.ok) {
      const detail = body.slice(0, 180).trim()
      throw new Error(
        `Mempool.space request failed (${response.status})${detail ? `: ${detail}` : '.'}`,
      )
    }
    return body
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('Mempool.space request timed out. Check your connection and retry.')
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

async function requestJson<T>(path: string, network: BitcoinNetwork): Promise<T> {
  const response = await requestText(path, network)
  try {
    return JSON.parse(response) as T
  } catch {
    throw new Error('Mempool.space returned an invalid response.')
  }
}

function sumSafe(values: number[]): number {
  if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw new Error('Mempool.space returned an invalid bitcoin amount.')
  }
  const total = values.reduce((sum, value) => sum + value, 0)
  if (!Number.isSafeInteger(total)) throw new Error('Bitcoin balance is too large to display safely.')
  return total
}

function mapActivity(transactions: EsploraTransaction[], address: string): WalletActivity[] {
  return transactions.map((transaction) => {
    const sent = sumSafe(
      transaction.vin
        .filter((input) => input.prevout?.scriptpubkey_address === address)
        .map((input) => input.prevout!.value),
    )
    const received = sumSafe(
      transaction.vout
        .filter((output) => output.scriptpubkey_address === address)
        .map((output) => output.value),
    )
    return {
      txid: transaction.txid,
      deltaSats: received - sent,
      confirmed: transaction.status.confirmed,
      blockTime: transaction.status.block_time ?? null,
    }
  })
}

export async function fetchAddressUtxos(
  address: string,
  network: BitcoinNetwork,
): Promise<EsploraUtxo[]> {
  const utxos = await requestJson<EsploraUtxo[]>(
    `/address/${encodeURIComponent(address)}/utxo`,
    network,
  )
  for (const utxo of utxos) {
    if (
      !/^[a-f0-9]{64}$/i.test(utxo.txid) ||
      !Number.isSafeInteger(utxo.vout) ||
      utxo.vout < 0 ||
      !Number.isSafeInteger(utxo.value) ||
      utxo.value <= 0 ||
      typeof utxo.status?.confirmed !== 'boolean'
    ) {
      throw new Error('Mempool.space returned invalid unspent-output data.')
    }
  }
  return utxos
}

export async function fetchAddressSnapshot(
  address: string,
  network: BitcoinNetwork,
): Promise<WalletSnapshot> {
  const [utxos, transactions] = await Promise.all([
    fetchAddressUtxos(address, network),
    requestJson<EsploraTransaction[]>(
      `/address/${encodeURIComponent(address)}/txs`,
      network,
    ),
  ])
  return {
    confirmedSats: sumSafe(
      utxos.filter((utxo) => utxo.status.confirmed).map((utxo) => utxo.value),
    ),
    unconfirmedSats: sumSafe(
      utxos.filter((utxo) => !utxo.status.confirmed).map((utxo) => utxo.value),
    ),
    utxos,
    activity: mapActivity(transactions, address),
  }
}

export async function fetchRecommendedFees(
  network: BitcoinNetwork,
): Promise<RecommendedFees> {
  const fees = await requestJson<RecommendedFees>('/v1/fees/recommended', network)
  if (
    !Number.isFinite(fees.fastestFee) ||
    !Number.isFinite(fees.halfHourFee) ||
    !Number.isFinite(fees.hourFee) ||
    fees.fastestFee < 1 ||
    fees.halfHourFee < 1 ||
    fees.hourFee < 1
  ) {
    throw new Error('Mempool.space returned invalid fee estimates.')
  }
  return fees
}

export async function fetchRawTransaction(
  txid: string,
  network: BitcoinNetwork,
): Promise<string> {
  if (!/^[a-f0-9]{64}$/i.test(txid)) throw new Error('Invalid transaction ID.')
  return (await requestText(`/tx/${txid}/hex`, network)).trim()
}

export async function broadcastTransaction(
  transactionHex: string,
  network: BitcoinNetwork,
): Promise<string> {
  const txid = await requestText('/tx', network, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: transactionHex,
  })
  const normalizedTxid = txid.trim()
  if (!/^[a-f0-9]{64}$/i.test(normalizedTxid)) {
    throw new Error(`Broadcast response was not a transaction ID: ${normalizedTxid.slice(0, 80)}`)
  }
  return normalizedTxid
}

export function getExplorerTransactionUrl(txid: string, network: BitcoinNetwork): string {
  const prefix = network === 'mainnet' ? '' : '/testnet'
  return `https://mempool.space${prefix}/tx/${encodeURIComponent(txid)}`
}
