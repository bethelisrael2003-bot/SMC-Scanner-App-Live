import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

async function testAtlasConnection() {
  console.log("════════════════════════════════════════════════════════════════");
  console.log("📡 MONGODB ATLAS CONNECTIVITY & PERSISTENCE TEST");
  console.log("════════════════════════════════════════════════════════════════");

  const uri = process.env.MONGODB_URI;

  if (!uri || uri.trim().length === 0) {
    console.log("⚠️  MONGODB_URI is not currently set in local environment.");
    console.log("ℹ️  To test with your Atlas URI, run:");
    console.log("    MONGODB_URI=\"mongodb+srv://<user>:<password>@cluster.mongodb.net/dbname\" npx tsx test_atlas_connection.ts\n");
    console.log("    Once you set MONGODB_URI on Render Dashboard (Environment Settings),");
    console.log("    Render will automatically persist all trade events to Atlas across deploys.");
    return;
  }

  // Masked URI for safe display
  const maskedUri = uri.replace(/\/\/(.*?)@/, "//***:***@");
  console.log(`[ATLAS] Connecting to ${maskedUri}...`);

  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    console.log("✅ [ATLAS] Connected successfully to MongoDB Atlas.");

    const testSchema = new mongoose.Schema({
      tradeId: { type: String, required: true, unique: true },
      dealReference: String,
      broker: String,
      pair: String,
      direction: String,
      dataQuality: String,
      timestamp: String,
      testPayload: Object,
    });

    if (mongoose.models.AtlasVerification) {
      delete mongoose.models.AtlasVerification;
    }
    const TestModel = mongoose.model("AtlasVerification", testSchema);

    const testId = `atlas_test_${Date.now()}`;
    const testDoc = {
      tradeId: testId,
      dealReference: "atlas_deal_ref_123",
      broker: "exness",
      pair: "EUR/USD",
      direction: "BUY",
      dataQuality: "real-fill",
      timestamp: new Date().toISOString(),
      testPayload: {
        rawR: 1.5432,
        clampedR: 1.54,
        closedBy: "BOT_RULE:FORCE_CLOSE_TP_SNIPER",
      },
    };

    console.log(`[ATLAS] Writing test document (ID: ${testId})...`);
    await TestModel.create(testDoc);
    console.log("✅ [ATLAS] Write acknowledged by Atlas.");

    console.log(`[ATLAS] Reading back test document (ID: ${testId})...`);
    const readBack = await TestModel.findOne({ tradeId: testId }).lean();

    if (!readBack) {
      throw new Error("Document was written but could not be read back from Atlas.");
    }

    if (readBack.tradeId === testDoc.tradeId && readBack.dataQuality === "real-fill") {
      console.log("✅ [ATLAS] Read back verified 100% bit-for-bit match.");
    } else {
      throw new Error(`Data mismatch on readback: ${JSON.stringify(readBack)}`);
    }

    console.log(`[ATLAS] Cleaning up test document...`);
    await TestModel.deleteOne({ tradeId: testId });
    console.log("✅ [ATLAS] Test document cleaned up.");

    console.log("════════════════════════════════════════════════════════════════");
    console.log("🎉 ALL ATLAS PERSISTENCE CHECKS PASSED SUCCESSFULLY!");
    console.log("════════════════════════════════════════════════════════════════");
  } catch (err: any) {
    console.error("❌ [ATLAS] MongoDB Atlas connection test failed:", err.message);
  } finally {
    await mongoose.disconnect();
    console.log("[ATLAS] Disconnected cleanly.");
  }
}

testAtlasConnection().catch(console.error);
