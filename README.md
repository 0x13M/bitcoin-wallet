# Lobster Wallet

A browser-based Bitcoin wallet for local keys and the UniSat browser extension. It supports Bitcoin mainnet and testnet, local BIP-84 native SegWit addresses, live balance/activity, fee estimates, message signing, PSBT review/signing, and transaction broadcasting.

## Run locally

```sh
npm install
npm run dev
```

Use the app on `localhost` or another trusted HTTPS origin. Clipboard access requires a secure context.

## Wallet behavior

- **Local wallet:** create a 12-word BIP-39 phrase or restore a phrase. The app derives the first BIP-84 receive address (`m/84'/0'/0'/0/0` on mainnet and `m/84'/1'/0'/0/0` on testnet). The phrase and key remain in JavaScript memory only; they are not sent to a server or saved in browser storage. Reloading or forgetting the wallet removes the in-memory key. Back up the phrase offline before signing.
- **UniSat:** connect explicitly from the app. It can ask UniSat to sign BIP-322 simple messages and PSBTs, or to send bitcoin through the extension's confirmation flow.
- **Live data:** address UTXOs, recent transactions, and recommended fees are loaded from Mempool.space's public Esplora API. The service receives the queried address and your IP address.
- **Send bitcoin:** create a reviewed transaction from confirmed UTXOs. Local signing verifies each selected previous transaction ID, value, and wallet script before signing; a fresh quote is required if inputs or fees change. UniSat handles signing and confirmation for connected-wallet sends. Both send modes broadcast the transaction after the final confirmation.
- **PSBTs:** paste a base64 PSBT to inspect recipients, amounts, input count, and the fee implied by PSBT input values. Signing requires an explicit review confirmation and known input values. The app adds signatures only; it does not finalize or broadcast PSBTs.
- **Network:** testnet is selected by default. Mainnet is available but requires an additional confirmation.

The elliptic-curve adapter uses `@bitcoinerlab/secp256k1` (Noble-based) instead of WebAssembly so the wallet runs with Vite's browser bundler without a WASM plugin.

## Important safety limitations

This is an experimental, unaudited reference app—not production wallet software. Do not use it to store or manage meaningful funds. For real funds, use a well-reviewed hardware wallet and independently verify every address, amount, and fee on the signing device.

The local signer derives only the first BIP-84 receive key, spends confirmed UTXOs from that address, and does not discover additional wallet accounts. Fee rates are estimates, and balance/activity data depend on Mempool.space. Verify every destination and amount; UniSat shows its own final confirmation. The app has no wallet backend and never uploads private keys.
