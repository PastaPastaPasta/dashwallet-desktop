import { describe, expect, it } from "vitest";
import { detectExternalCrypto, validateDexAddress } from "./address";

describe("detectExternalCrypto", () => {
  it("never matches Dash addresses, Dash URIs, or plain usernames", () => {
    expect(detectExternalCrypto("Xj1x4W7mX7a9f3vG2h5k8n2p4q6r8s1t2u")).toBeNull();
    expect(detectExternalCrypto("7X5a9f3vG2h5k8n2p4q6r8s1t2u3v4w5x6")).toBeNull();
    expect(detectExternalCrypto("yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf")).toBeNull();
    expect(detectExternalCrypto("8NPbcFfabtNmmxKdGwhHomdYfVs6gikbPf")).toBeNull();
    expect(detectExternalCrypto("dash:Xj1x4W7mX7a9f3vG2h5k8n2p4q6r8s1t2u?amount=1.5")).toBeNull();
    expect(detectExternalCrypto("pay:yNPbcFfabtNmmxKdGwhHomdYfVs6gikbPf")).toBeNull();
    expect(detectExternalCrypto("dashpay://user?id=fixture&username=bob")).toBeNull();
    expect(detectExternalCrypto("alice")).toBeNull();
    expect(detectExternalCrypto("@bob")).toBeNull();
    expect(detectExternalCrypto("tdash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq9f8e7d")).toBeNull();
  });

  it("detects Bitcoin addresses and BIP-21 URIs", () => {
    const segwit = detectExternalCrypto("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
    expect(segwit).toMatchObject({ chain: "BTC", symbol: "BTC", assetId: "BTC.BTC", address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" });

    const legacy = detectExternalCrypto("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa");
    expect(legacy).toMatchObject({ chain: "BTC", assetId: "BTC.BTC" });

    const uri = detectExternalCrypto("bitcoin:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4?amount=0.015");
    expect(uri).toMatchObject({
      chain: "BTC",
      assetId: "BTC.BTC",
      address: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
      externalAmount: "0.015",
    });
  });

  it("detects EVM addresses and EIP-681 URIs with chain IDs", () => {
    const bare = detectExternalCrypto("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045");
    expect(bare).toMatchObject({ chain: "ETH", isEvm: true, assetId: "ETH.ETH" });
    expect(bare!.evmChoices.length).toBeGreaterThan(5);

    const arb = detectExternalCrypto("ethereum:0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045@42161?value=500000000000000000");
    expect(arb).toMatchObject({
      chain: "ARB",
      chainName: "Arbitrum",
      assetId: "ARB.ETH",
      address: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
      externalAmount: "0.5",
    });
  });

  it("detects Solana, Litecoin, Dogecoin, BCH, ZEC, XRP, ADA, TRON, TON, SUI, THOR, MAYA, NEAR", () => {
    expect(detectExternalCrypto("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU")).toMatchObject({ chain: "SOL", assetId: "SOL.SOL" });
    expect(detectExternalCrypto("solana:7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU?amount=2.5")).toMatchObject({ chain: "SOL", externalAmount: "2.5" });
    expect(detectExternalCrypto("ltc1q2w3e4r5t6y7u8i9o0p1a2s3d4f5g6h7j8k9l0m")).toMatchObject({ chain: "LTC", assetId: "LTC.LTC" });
    expect(detectExternalCrypto("DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L")).toMatchObject({ chain: "DOGE", assetId: "DOGE.DOGE" });
    expect(detectExternalCrypto("bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a")).toMatchObject({ chain: "BCH", assetId: "BCH.BCH" });
    expect(detectExternalCrypto("t1Rv4exT7bqhZqi2j7xz8bUHDMxwosrjADU")).toMatchObject({ chain: "ZEC", assetId: "ZEC.ZEC" });
    expect(detectExternalCrypto("rEb8TK3gBgk5auZkwc6sHnwrGVJH8DuaLh")).toMatchObject({ chain: "XRP", assetId: "XRP.XRP" });
    expect(detectExternalCrypto("addr1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh")).toMatchObject({ chain: "ADA", assetId: "ADA.ADA" });
    expect(detectExternalCrypto("TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL")).toMatchObject({ chain: "TRON", assetId: "TRON.TRX" });
    expect(detectExternalCrypto("EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c")).toMatchObject({ chain: "TON", assetId: "TON.TON" });
    expect(detectExternalCrypto("0x" + "ab".repeat(32))).toMatchObject({ chain: "SUI", assetId: "SUI.SUI" });
    expect(detectExternalCrypto("thor1q2w3e4r5t6y7u8i9o0p1a2s3d4f5g6h7j8k9l0")).toMatchObject({ chain: "THOR", assetId: "THOR.RUNE" });
    expect(detectExternalCrypto("maya1q2w3e4r5t6y7u8i9o0p1a2s3d4f5g6h7j8k9l0")).toMatchObject({ chain: "MAYA", assetId: "MAYA.CACAO" });
    expect(detectExternalCrypto("alice.near")).toMatchObject({ chain: "NEAR", assetId: "NEAR.NEAR" });
  });
});

describe("validateDexAddress", () => {
  it("accepts valid addresses and rejects Dash addresses", () => {
    expect(validateDexAddress("BTC", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4")).toBeNull();
    expect(validateDexAddress("ARB", "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045")).toBeNull();
    expect(validateDexAddress("BTC", "Xj1x4W7mX7a9f3vG2h5k8n2p4q6r8s1t2u")).not.toBeNull();
    expect(validateDexAddress("THOR", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4")).not.toBeNull();
  });
});
