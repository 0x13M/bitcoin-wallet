import { BIP32Factory } from 'bip32'
import ecc from '@bitcoinerlab/secp256k1'
import * as bip39 from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { initEccLib, networks, payments, Psbt, Transaction } from 'bitcoinjs-lib'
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
