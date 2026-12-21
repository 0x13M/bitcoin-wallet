# Lobster Wallet

A browser-based Bitcoin wallet starter for local keys and the UniSat browser extension. It supports Bitcoin mainnet and testnet, local BIP-84 native SegWit addresses, BIP-322 message signing through UniSat, and PSBT review/signing.

## Run locally

```sh
npm install
npm run dev
```

Use the app on `localhost` or another trusted HTTPS origin. Clipboard access requires a secure context.

## Wallet behavior

- **Local wallet:** create a 12-word BIP-39 phrase or restore a phrase. The app derives the first BIP-84 receive address (`m/84'/0'/0'/0/0` on mainnet and `m/84'/1'/0'/0/0` on testnet). The phrase and key remain in JavaScript memory only; they are not sent to a server or saved in browser storage. Reloading or forgetting the wallet removes the in-memory key. Back up the phrase offline before signing.
- **UniSat:** connect explicitly from the app. It can ask UniSat to sign BIP-322 simple messages and PSBTs. The app switches UniSat to the selected network when connecting.
- **PSBTs:** paste a base64 PSBT to inspect recipients, amounts, input count, and fee when input values are present. Signing requires an explicit review confirmation and a known fee. The app adds signatures only; it does not finalize or broadcast transactions.
- **Network:** testnet is selected by default. Mainnet is available but requires an additional confirmation.

The elliptic-curve adapter uses `@bitcoinerlab/secp256k1` (Noble-based) instead of WebAssembly so the wallet runs with Vite's browser bundler without a WASM plugin.

## Important safety limitations

This is an experimental, unaudited reference app—not production wallet software. Do not use it to store or manage meaningful funds. For real funds, use a well-reviewed hardware wallet and independently verify every address, amount, and fee on the signing device.

The local signer derives only the first BIP-84 receive key and will sign only inputs it recognizes. It does not discover balances, create transactions, estimate fees, finalize transactions, or broadcast. The app has no backend and makes no blockchain API calls.
