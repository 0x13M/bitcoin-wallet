import { describe, expect, it } from 'vitest'
import { networks, payments, Psbt, Transaction } from 'bitcoinjs-lib'
import {
  createLocalSpendPsbt,
  createLocalWallet,
  selectLocalSpendPlan,
  signAndFinalizeLocalPsbt,
  signPsbtWithLocalWallet,
  summarizePsbt,
} from './bitcoin'

const mnemonic =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe('local Bitcoin wallet', () => {
  it('derives standard BIP-84 addresses for both networks', async () => {
    const mainnet = await createLocalWallet(mnemonic, 'mainnet')
    const testnet = await createLocalWallet(mnemonic, 'testnet')

    expect(mainnet.address).toBe('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')
    expect(testnet.address).toBe('tb1q6rz28mcfaxtmd6v789l9rrlrusdprr9pqcpvkl')
    expect(mainnet.path).toBe("m/84'/0'/0'/0/0")
    expect(testnet.path).toBe("m/84'/1'/0'/0/0")
  })

  it('rejects invalid recovery phrases', async () => {
    await expect(createLocalWallet('not a valid phrase', 'testnet')).rejects.toThrow(
      'That recovery phrase is not valid.',
    )
  })
})

describe('PSBT review and signing', () => {
  async function createTestPsbt(
    includeInputValue = true,
    mismatchPreviousTransaction = false,
  ): Promise<{
    base64: string
    wallet: Awaited<ReturnType<typeof createLocalWallet>>
  }> {
    const wallet = await createLocalWallet(mnemonic, 'testnet')
    const psbt = new Psbt({ network: networks.testnet })
    if (includeInputValue) {
      const funding = new Transaction()
      funding.addInput(new Uint8Array(32).fill(1), 0)
      funding.addOutput(
        payments.p2wpkh({ pubkey: wallet.keyPair.publicKey, network: networks.testnet }).output!,
        100_000n,
      )
      psbt.addInput({
        hash: mismatchPreviousTransaction
          ? new Uint8Array(32).fill(9)
          : funding.getId(),
        index: 0,
        nonWitnessUtxo: funding.toBuffer(),
      })
    } else {
      psbt.addInput({ hash: new Uint8Array(32).fill(2), index: 0 })
    }
    psbt.addOutput({ address: wallet.address, value: 90_000n })
    return { base64: psbt.toBase64(), wallet }
  }

  it('reports recipients and the fee when input values are available', async () => {
    const { base64 } = await createTestPsbt()

    expect(summarizePsbt(base64, 'testnet')).toEqual({
      outputs: [{ address: 'tb1q6rz28mcfaxtmd6v789l9rrlrusdprr9pqcpvkl', sats: 90_000 }],
      inputCount: 1,
      feeSats: 10_000,
    })
  })

  describe('local transaction creation', () => {
    it('builds a fee-quoted transaction and finalizes a wallet signature', async () => {
      const wallet = await createLocalWallet(mnemonic, 'testnet')
      const funding = new Transaction()
      funding.addInput(new Uint8Array(32).fill(3), 0)
      funding.addOutput(
        payments.p2wpkh({ pubkey: wallet.keyPair.publicKey, network: networks.testnet }).output!,
        100_000n,
      )
      const utxo = {
        txid: funding.getId(),
        vout: 0,
        value: 100_000,
        rawTransactionHex: funding.toHex(),
      }
      const plan = selectLocalSpendPlan(
        wallet.address,
        wallet.address,
        90_000,
        1,
        [utxo],
        'testnet',
      )
      const psbt = createLocalSpendPsbt(wallet, plan, [utxo], 'testnet')
      const summary = summarizePsbt(psbt, 'testnet')
      const transactionHex = signAndFinalizeLocalPsbt(psbt, 'testnet', wallet)
      const transaction = Transaction.fromHex(transactionHex)

      expect(plan.feeSats).toBe(141)
      expect(plan.changeSats).toBe(9_859)
      expect(summary.feeSats).toBe(141)
      expect(transaction.outs).toHaveLength(2)
      expect(transaction.ins).toHaveLength(1)
    })

    it('refuses to create a spend with insufficient confirmed funds', async () => {
      const wallet = await createLocalWallet(mnemonic, 'testnet')

      expect(() =>
        selectLocalSpendPlan(wallet.address, wallet.address, 100_000, 10, [], 'testnet'),
      ).toThrow('Insufficient confirmed bitcoin to cover the amount and network fee.')
    })
  })

  it('leaves the fee unknown when an input value is absent', async () => {
    const { base64 } = await createTestPsbt(false)

    expect(summarizePsbt(base64, 'testnet').feeSats).toBeNull()
  })

  it('rejects a previous transaction that does not match the input outpoint', async () => {
    const { base64 } = await createTestPsbt(true, true)

    expect(() => summarizePsbt(base64, 'testnet')).toThrow(
      'PSBT input 1 has a mismatched previous transaction.',
    )
  })

  it('adds a local signature without finalizing the PSBT', async () => {
    const { base64, wallet } = await createTestPsbt()
    const signed = Psbt.fromBase64(signPsbtWithLocalWallet(base64, 'testnet', wallet))

    expect(signed.data.inputs[0]?.partialSig).toHaveLength(1)
    expect(signed.data.inputs[0]?.finalScriptWitness).toBeUndefined()
  })
})
