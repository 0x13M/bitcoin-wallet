import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  broadcastTransaction,
  fetchAddressSnapshot,
  fetchRecommendedFees,
} from './esplora'

const address = 'tb1qexampleaddress'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Mempool.space Esplora client', () => {
  it('loads confirmed and unconfirmed balances and recent activity', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith(`/address/${address}/utxo`)) {
        return new Response(
          JSON.stringify([
            {
              txid: 'a'.repeat(64),
              vout: 0,
              value: 100_000,
              status: { confirmed: true },
            },
            {
              txid: 'b'.repeat(64),
              vout: 1,
              value: 20_000,
              status: { confirmed: false },
            },
          ]),
        )
      }
      if (url.endsWith(`/address/${address}/txs`)) {
        return new Response(
          JSON.stringify([
            {
              txid: 'c'.repeat(64),
              fee: 1_000,
              status: { confirmed: true, block_time: 1_700_000_000 },
              vin: [{ prevout: { scriptpubkey_address: 'tb1qother', value: 50_000 } }],
              vout: [{ scriptpubkey_address: address, value: 40_000 }],
            },
            {
              txid: 'd'.repeat(64),
              fee: 1_000,
              status: { confirmed: false },
              vin: [{ prevout: { scriptpubkey_address: address, value: 50_000 } }],
              vout: [{ scriptpubkey_address: 'tb1qother', value: 49_000 }],
            },
          ]),
        )
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const snapshot = await fetchAddressSnapshot(address, 'testnet')

    expect(snapshot.confirmedSats).toBe(100_000)
    expect(snapshot.unconfirmedSats).toBe(20_000)
    expect(snapshot.activity.map((transaction) => transaction.deltaSats)).toEqual([
      40_000,
      -50_000,
    ])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('loads recommended fee rates and broadcasts raw transactions', async () => {
    const txid = 'e'.repeat(64)
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ fastestFee: 12, halfHourFee: 8, hourFee: 5 }),
        ),
      )
      .mockResolvedValueOnce(new Response(txid))
    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchRecommendedFees('testnet')).resolves.toEqual({
      fastestFee: 12,
      halfHourFee: 8,
      hourFee: 5,
    })
    await expect(broadcastTransaction('02000000', 'testnet')).resolves.toBe(txid)
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: 'POST',
      body: '02000000',
    })
  })
})
