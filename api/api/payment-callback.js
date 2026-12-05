import { Bot } from "grammy";
import { createClient } from "@supabase/supabase-js";

const bot = new Bot(process.env.BOT_TOKEN);
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const payload = req.body?.response || req.body;
    const status = payload?.Status;
    const externalRef = payload?.ExternalReference;
    const checkoutId = payload?.CheckoutRequestID;

    // Look up the pending order by external_reference (order.id) or checkout_request_id
    let query = supabase.from("orders").select("*, movies(*)");
    if (externalRef) {
      query = query.eq("id", externalRef);
    } else if (checkoutId) {
      query = query.eq("checkout_request_id", checkoutId);
    } else {
      return res.status(400).json({ error: "Missing transaction reference" });
    }

    const { data: order } = await query.single();

    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    // Prevent duplicate delivery if PayHero retries the webhook
    if (order.status === "paid") {
      return res.status(200).json({ received: true });
    }

    if (status === "Success") {
      await supabase
        .from("orders")
        .update({ status: "paid" })
        .eq("id", order.id);

      const movie = order.movies;
      await bot.api.sendMessage(
        order.telegram_user_id,
        `✅ *Payment Received!* Sending *${movie.title}* now...`,
        { parse_mode: "Markdown" }
      );

      // Deliver video using stored Telegram file_id
      try {
        await bot.api.sendVideo(order.telegram_user_id, movie.telegram_file_id, {
          caption: `🎬 *${movie.title}*\nEnjoy!`,
          parse_mode: "Markdown",
        });
      } catch {
        // Fallback if uploaded as a file/document instead of compressed video
        await bot.api.sendDocument(order.telegram_user_id, movie.telegram_file_id, {
          caption: `🎬 *${movie.title}*\nEnjoy!`,
          parse_mode: "Markdown",
        });
      }
    } else {
      await supabase
        .from("orders")
        .update({ status: "failed" })
        .eq("id", order.id);

      await bot.api.sendMessage(
        order.telegram_user_id,
        "❌ Payment was cancelled or failed. Send /movies to try again."
      );
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error("PayHero Callback Error:", err);
    return res.status(500).json({ error: "Internal Server Error" });
  }
        }
        
