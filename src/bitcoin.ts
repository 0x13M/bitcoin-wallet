import { BIP32Factory } from 'bip32'
import ecc from '@bitcoinerlab/secp256k1'
import * as bip39 from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import {
  address as bitcoinAddress,
  initEccLib,
  networks,
  payments,
  Psbt,
  Transaction,
} from 'bitcoinjs-lib'
import { ECPairFactory } from 'ecpair'

initEccLib(ecc)

const bip32 = BIP32Factory(ecc)
const ECPair = ECPairFactory(ecc)

export type BitcoinNetwork = 'mainnet' | 'testnet'

export type LocalWallet = {
  address: string
  path: string
  keyPair: ReturnType<typeof ECPair.fromPrivateKey>
}

export type PsbtOutputSummary = {
  address: string
  sats: number
}

export type PsbtSummary = {
  outputs: PsbtOutputSummary[]
  inputCount: number
  feeSats: number | null
}

export type SpendUtxo = {
  txid: string
  vout: number
  value: number
}

export type VerifiedSpendUtxo = SpendUtxo & {
  rawTransactionHex: string
}

export type LocalSpendPlan = {
  recipientAddress: string
  amountSats: number
  feeRate: number
  feeSats: number
  changeSats: number
  estimatedVbytes: number
  selectedUtxos: SpendUtxo[]
}

const MAX_LOCAL_SPEND_INPUTS = 100

function getBitcoinNetwork(network: BitcoinNetwork) {
  return network === 'mainnet' ? networks.bitcoin : networks.testnet
}

export async function createLocalWallet(
  mnemonic: string,
  network: BitcoinNetwork,
): Promise<LocalWallet> {
  const normalizedMnemonic = mnemonic.trim().toLowerCase().replace(/\s+/g, ' ')
  if (!bip39.validateMnemonic(normalizedMnemonic, wordlist)) {
    throw new Error('That recovery phrase is not valid.')
  }

  const bitcoinNetwork = getBitcoinNetwork(network)
  const seed = await bip39.mnemonicToSeed(normalizedMnemonic)
  const path = network === 'mainnet' ? "m/84'/0'/0'/0/0" : "m/84'/1'/0'/0/0"
  const child = bip32.fromSeed(seed, bitcoinNetwork).derivePath(path)
  if (!child.privateKey) throw new Error('Could not derive a private key.')

  const keyPair = ECPair.fromPrivateKey(child.privateKey, { network: bitcoinNetwork })
  const address = payments.p2wpkh({ pubkey: keyPair.publicKey, network: bitcoinNetwork }).address
  if (!address) throw new Error('Could not derive a Bitcoin address.')

  return { address, path, keyPair }
}

export function generateMnemonic(): string {
  return bip39.generateMnemonic(wordlist, 128)
}

function outputVbytes(scriptLength: number): number {
  const scriptLengthBytes = scriptLength < 253 ? 1 : scriptLength <= 0xffff ? 3 : 5
  return 8 + scriptLengthBytes + scriptLength
}

function estimateSpendVbytes(inputCount: number, outputScripts: Uint8Array[]): number {
  const inputCountBytes = inputCount < 253 ? 1 : inputCount <= 0xffff ? 3 : 5
  const outputCountBytes = outputScripts.length < 253 ? 1 : 3
  return (
    4 +
    inputCountBytes +
    inputCount * 69 +
    outputCountBytes +
    outputScripts.reduce((total, script) => total + outputVbytes(script.length), 0) +
    4
  )
}

export function selectLocalSpendPlan(
  walletAddress: string,
  recipientAddress: string,
  amountSats: number,
  feeRate: number,
  availableUtxos: SpendUtxo[],
  network: BitcoinNetwork,
): LocalSpendPlan {
  const bitcoinNetwork = getBitcoinNetwork(network)
  const recipientScript = bitcoinAddress.toOutputScript(recipientAddress, bitcoinNetwork)
  const changeScript = bitcoinAddress.toOutputScript(walletAddress, bitcoinNetwork)
  if (!Number.isSafeInteger(amountSats) || amountSats <= 0) {
    throw new Error('Enter an amount greater than zero.')
  }
  if (!Number.isFinite(feeRate) || feeRate < 1 || feeRate > 10_000) {
    throw new Error('Fee rate must be between 1 and 10,000 sat/vB.')
  }

  const seen = new Set<string>()
  const utxos = availableUtxos.map((utxo) => {
    const outpoint = `${utxo.txid}:${utxo.vout}`
    if (
      !/^[a-f0-9]{64}$/i.test(utxo.txid) ||
      !Number.isSafeInteger(utxo.vout) ||
      utxo.vout < 0 ||
      !Number.isSafeInteger(utxo.value) ||
      utxo.value <= 0 ||
      seen.has(outpoint)
    ) {
      throw new Error('Wallet service returned invalid or duplicate unspent outputs.')
    }
    seen.add(outpoint)
    return utxo
  })

  utxos.sort((a, b) => b.value - a.value || a.txid.localeCompare(b.txid) || a.vout - b.vout)
  const selectedUtxos: SpendUtxo[] = []
  let totalInputSats = 0

  for (const utxo of utxos) {
    selectedUtxos.push(utxo)
    if (selectedUtxos.length > MAX_LOCAL_SPEND_INPUTS) {
      throw new Error(
        `This transaction would use more than ${MAX_LOCAL_SPEND_INPUTS} inputs. Consolidate smaller amounts first.`,
      )
    }
    totalInputSats += utxo.value
    if (!Number.isSafeInteger(totalInputSats)) {
      throw new Error('Available wallet balance is too large to spend safely.')
    }

    const noChangeVbytes = estimateSpendVbytes(selectedUtxos.length, [recipientScript])
    const noChangeFee = Math.ceil(noChangeVbytes * feeRate)
    const withChangeVbytes = estimateSpendVbytes(selectedUtxos.length, [
      recipientScript,
      changeScript,
    ])
    const withChangeFee = Math.ceil(withChangeVbytes * feeRate)
    const changeSats = totalInputSats - amountSats - withChangeFee

    if (changeSats >= 546) {
      return {
        recipientAddress,
        amountSats,
        feeRate,
        feeSats: withChangeFee,
        changeSats,
        estimatedVbytes: withChangeVbytes,
        selectedUtxos,
      }
    }

    const actualNoChangeFee = totalInputSats - amountSats
    if (actualNoChangeFee >= noChangeFee) {
      return {
        recipientAddress,
        amountSats,
        feeRate,
        feeSats: actualNoChangeFee,
        changeSats: 0,
        estimatedVbytes: noChangeVbytes,
        selectedUtxos,
      }
    }
  }

  throw new Error('Insufficient confirmed bitcoin to cover the amount and network fee.')
}

export function createLocalSpendPsbt(
  wallet: LocalWallet,
  plan: LocalSpendPlan,
  verifiedUtxos: VerifiedSpendUtxo[],
  network: BitcoinNetwork,
): string {
  const bitcoinNetwork = getBitcoinNetwork(network)
  const walletScript = bitcoinAddress.toOutputScript(wallet.address, bitcoinNetwork)
  const verifiedByOutpoint = new Map(
    verifiedUtxos.map((utxo) => [`${utxo.txid}:${utxo.vout}`, utxo]),
  )
  const psbt = new Psbt({ network: bitcoinNetwork })

  for (const utxo of plan.selectedUtxos) {
    const verified = verifiedByOutpoint.get(`${utxo.txid}:${utxo.vout}`)
    if (!verified) throw new Error('A selected wallet output could not be verified.')
    const previousTransaction = Transaction.fromHex(verified.rawTransactionHex)
    if (previousTransaction.getId().toLowerCase() !== utxo.txid.toLowerCase()) {
      throw new Error(`Wallet output ${utxo.txid}:${utxo.vout} failed transaction verification.`)
    }
    const previousOutput = previousTransaction.outs[utxo.vout]
    if (
      !previousOutput ||
      Number(previousOutput.value) !== utxo.value ||
      previousOutput.script.length !== walletScript.length ||
      previousOutput.script.some((byte, index) => byte !== walletScript[index])
    ) {
      throw new Error(`Wallet output ${utxo.txid}:${utxo.vout} does not match this wallet.`)
    }
    psbt.addInput({
      hash: utxo.txid,
      index: utxo.vout,
      nonWitnessUtxo: previousTransaction.toBuffer(),
    })
  }

  psbt.addOutput({ address: plan.recipientAddress, value: BigInt(plan.amountSats) })
  if (plan.changeSats > 0) {
    psbt.addOutput({ address: wallet.address, value: BigInt(plan.changeSats) })
  }
  return psbt.toBase64()
}

export function signAndFinalizeLocalPsbt(
  base64: string,
  network: BitcoinNetwork,
  wallet: LocalWallet,
): string {
  const psbt = Psbt.fromBase64(base64.trim(), { network: getBitcoinNetwork(network) })
  if (psbt.data.inputs.length === 0) throw new Error('PSBT has no inputs.')
  psbt.signAllInputs(wallet.keyPair)
  psbt.finalizeAllInputs()
  return psbt.extractTransaction().toHex()
}

function getInputValue(
  input: Psbt['data']['inputs'][number],
  outputIndex: number,
  expectedTransactionHash: Uint8Array,
  inputNumber: number,
): number | null {
  if (input.witnessUtxo) {
    const value = Number(input.witnessUtxo.value)
    return Number.isSafeInteger(value) ? value : null
  }

  if (input.nonWitnessUtxo) {
    const previousTransaction = Transaction.fromBuffer(input.nonWitnessUtxo)
    const hashMismatch = previousTransaction
      .getHash()
      .some((byte, index) => byte !== expectedTransactionHash[index])
    if (hashMismatch) {
      throw new Error(
        `PSBT input ${inputNumber + 1} has a mismatched previous transaction.`,
      )
    }
    const output = previousTransaction.outs[outputIndex]
    if (!output) return null
    const value = Number(output.value)
    return Number.isSafeInteger(value) ? value : null
  }

  return null
}

export function summarizePsbt(
  base64: string,
  network: BitcoinNetwork,
): PsbtSummary {
  const psbt = Psbt.fromBase64(base64.trim(), { network: getBitcoinNetwork(network) })
  let inputTotal = 0
  let hasAllInputValues = true

  for (const [index, input] of psbt.data.inputs.entries()) {
    const txInput = psbt.txInputs[index]!
    const value = getInputValue(input, txInput.index, txInput.hash, index)
    if (value === null) {
      hasAllInputValues = false
    } else {
      inputTotal += value
      if (!Number.isSafeInteger(inputTotal)) {
        throw new Error('PSBT input total is too large to review safely.')
      }
    }
  }

  const outputs = psbt.txOutputs.map((output) => {
    const scriptHex = Array.from(output.script, (byte) => byte.toString(16).padStart(2, '0')).join('')
    const address = output.address ?? `Script: ${scriptHex}`
    const sats = Number(output.value)
    if (!Number.isSafeInteger(sats)) throw new Error('PSBT contains an invalid output amount.')
    return { address, sats }
  })

  const outputTotal = outputs.reduce((total, output) => total + output.sats, 0)
  if (!Number.isSafeInteger(outputTotal)) {
    throw new Error('PSBT output total is too large to review safely.')
  }
  const feeSats = hasAllInputValues ? inputTotal - outputTotal : null
  if (feeSats !== null && feeSats < 0) throw new Error('PSBT outputs exceed its known input value.')

  return { outputs, inputCount: psbt.data.inputs.length, feeSats }
}

export function signPsbtWithLocalWallet(
  base64: string,
  network: BitcoinNetwork,
  wallet: LocalWallet,
): string {
  const psbt = Psbt.fromBase64(base64.trim(), { network: getBitcoinNetwork(network) })
  if (psbt.data.inputs.length === 0) throw new Error('PSBT has no inputs.')
  psbt.signAllInputs(wallet.keyPair)
  return psbt.toBase64()
}
