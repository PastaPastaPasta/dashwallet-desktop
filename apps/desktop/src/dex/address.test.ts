import { describe, expect, it } from "vitest";
import { detectExternalCrypto, validateDexAddress } from "./address";
import { buildDepositUri } from "./uri";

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

    // Omitting chainId defaults to Ethereum mainnet; an explicit unsupported chainId (e.g. Sepolia 11155111) is rejected.
    expect(
      detectExternalCrypto("ethereum:0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045?value=500000000000000000"),
    ).toMatchObject({ chain: "ETH", assetId: "ETH.ETH", externalAmount: "0.5" });
    expect(
      detectExternalCrypto("ethereum:0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045@11155111?value=500000000000000000"),
    ).toBeNull();
  });

  it("hands off a known token request as that token, never as the native coin", () => {
    const merchant = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
    const usdt = detectExternalCrypto(
      `ethereum:0xdAC17F958D2ee523a2206206994597C13D831ec7@1/transfer?address=${merchant}&uint256=2500000`,
    );
    expect(usdt).toMatchObject({
      chain: "ETH",
      symbol: "USDT",
      assetId: "ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7",
      address: merchant,
      externalAmount: "2.5",
      isEvm: false,
    });
    expect(detectExternalCrypto(`ethereum:0xaf88d065e77c8cC2239327C5EDb3A432268e5831@42161/transfer?address=${merchant}`))
      .toMatchObject({ chain: "ARB", symbol: "USDC", assetId: "ARB.USDC-0XAF88D065E77C8CC2239327C5EDB3A432268E5831" });

    const usdc = detectExternalCrypto(
      "solana:7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU?amount=1&spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    );
    expect(usdc).toMatchObject({
      chain: "SOL",
      symbol: "USDC",
      assetId: "SOL.USDC-EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      address: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
      externalAmount: "1",
    });
    expect(
      detectExternalCrypto("solana:7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU?spl-token=Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"),
    ).toMatchObject({ symbol: "USDT", assetId: "SOL.USDT-Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" });
  });

  it("refuses an unknown token request instead of handing off the native coin", () => {
    const merchant = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
    expect(detectExternalCrypto(`ethereum:0x1111111111111111111111111111111111111111@1/transfer?address=${merchant}&uint256=1`)).toBeNull();
    expect(detectExternalCrypto(`ethereum:0xdAC17F958D2ee523a2206206994597C13D831ec7@137/transfer?address=${merchant}`)).toBeNull();
    expect(detectExternalCrypto(`ethereum:0xdAC17F958D2ee523a2206206994597C13D831ec7@1/approve?address=${merchant}`)).toBeNull();
    expect(
      detectExternalCrypto("solana:7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU?amount=1&spl-token=So11111111111111111111111111111111111111112"),
    ).toBeNull();
    expect(detectExternalCrypto("solana:7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU?spl-token=toString")).toBeNull();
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
    expect(
      detectExternalCrypto("ton://transfer/EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c?amount=1500000000"),
    ).toMatchObject({ chain: "TON", assetId: "TON.TON", externalAmount: "1.5" });
    expect(
      detectExternalCrypto("ton://transfer/EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c?amount=1500000000&text=exchange-memo"),
    ).toBeNull();
    const suiAddr = "0x" + "ab".repeat(32);
    expect(detectExternalCrypto(suiAddr)).toMatchObject({ chain: "SUI", assetId: "SUI.SUI" });
    const suiUri = buildDepositUri({ id: "SUI.SUI", chain: "SUI", decimals: 9 }, suiAddr, "1.2");
    expect(detectExternalCrypto(suiUri)).toMatchObject({ chain: "SUI", assetId: "SUI.SUI", address: suiAddr, externalAmount: "1.2" });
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

  it("accepts Bech32 and Bech32m addresses whose checksum matches", () => {
    for (const [chain, addr] of [
      ["BTC", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"],
      ["BTC", "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4"],
      ["BTC", "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"],
      ["BTC", "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3"],
      ["BTC", "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0"],
      ["BTC", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"],
      ["LTC", "ltc1qd5wm03t5kcdupjuyq5jffpuacnaqahvfsdu8smf8z0u0pqdqpatqsdrn8h"],
      ["LTC", "LM2WMpR1Rp6j3Sa59cMXMs1SPzj9eXpGc1"],
      ["THOR", "thor166n4w5039meulfa3p6ydg60ve6ueac7tlt0jws"],
      ["MAYA", "maya166n4w5039meulfa3p6ydg60ve6ueac7tlu37cq"],
    ]) {
      expect(validateDexAddress(chain, addr), `${chain} ${addr}`).toBeNull();
    }
  });

  it("rejects a Bech32 address with one mistyped character as a typo", () => {
    for (const [chain, name, addr] of [
      ["BTC", "Bitcoin", "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdx"],
      ["BTC", "Bitcoin", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5"],
      ["BTC", "Bitcoin", "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj2"],
      ["BTC", "Bitcoin", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh"],
      ["BTC", "Bitcoin", "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd"],
      ["LTC", "Litecoin", "ltc1qd5wm03t5kcdupjuyq5jffpuacnaqahvfsdu8smf8z0u0pqdqpatqsdrn8g"],
      ["THOR", "THORChain", "thor166n4w5039meulfa3p6ydg60ve6ueac7tlt0jwq"],
      ["MAYA", "Maya", "maya1x9jj85ugrpf8j0nhq9p7c4qjn9a2ufnhmlvt5e"],
    ]) {
      expect(validateDexAddress(chain, addr), `${chain} ${addr}`).toBe(`This ${name} address has a typo. Check it and try again.`);
    }
  });
});
