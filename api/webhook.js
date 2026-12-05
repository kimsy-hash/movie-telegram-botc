import { Bot, InlineKeyboard, webhookCallback } from "grammy";
import { createClient } from "@supabase/supabase-js";

const bot = new Bot(process.env.BOT_TOKEN);
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// In-memory map to track which movie a user is currently paying for
const pendingSelection = new Map();

// 1. /start command
bot.command("start", async (ctx) => {
  await ctx.reply(
    "🎬 *Welcome to Movie & Series Store!*\n\n" +
    "Every movie/episode is only *KES 10*.\n" +
    "Type the *name of a movie or series* to search, or send /movies to browse.",
    { parse_mode: "Markdown" }
  );
});

// 2. /movies command - list latest 10 titles
bot.command("movies", async (ctx) => {
  const { data: movies, error } = await supabase
    .from("movies")
    .select("id, title, type, season, episode, price_kes")
    .order("created_at", { ascending: false })
    .limit(10);

  if (error || !movies?.length) {
    return ctx.reply("No movies available yet. Check back soon!");
  }

  const keyboard = new InlineKeyboard();
  for (const m of movies) {
    const label = m.type === "series"
      ? `${m.title} S${m.season || 1}E${m.episode || 1} - KES ${m.price_kes}`
      : `${m.title} - KES ${m.price_kes}`;
    keyboard.text(label, `buy_${m.id}`).row();
  }

  await ctx.reply("🍿 *Available Movies & Series:*\nTap a title to buy:", {
    parse_mode: "Markdown",
    reply_markup: keyboard,
  });
});

// 3. Admin Auto-Upload: Forward or send a video with its title in the caption
bot.on(["message:video", "message:document"], async (ctx) => {
  if (String(ctx.from?.id) !== String(process.env.ADMIN_TELEGRAM_ID)) {
    return ctx.reply("Type the name of a movie you want to watch!");
  }

  const fileId = ctx.message.video?.file_id || ctx.message.document?.file_id;
  const caption = (ctx.message.caption || "").trim();

  if (!fileId || !caption) {
    return ctx.reply("⚠️ Include the movie title in the caption when sending a video.");
  }

  const { error } = await supabase.from("movies").insert({
    title: caption,
    type: "movie",
    price_kes: 10,
    telegram_file_id: fileId,
  });

  if (error) {
    return ctx.reply(`❌ Database error: ${error.message}`);
  }

  await ctx.reply(`✅ Saved *${caption}* (KES 10) to catalog!`, {
    parse_mode: "Markdown",
  });
});

// 4. Button click: User selects a movie to buy
bot.callbackQuery(/^buy_(.+)$/, async (ctx) => {
  const movieId = ctx.match[1];
  await ctx.answerCallbackQuery();

  const { data: movie } = await supabase
    .from("movies")
    .select("*")
    .eq("id", movieId)
    .single();

  if (!movie) return ctx.reply("❌ Movie not found.");

  pendingSelection.set(ctx.from.id, movie);
  await ctx.reply(
    `🎬 *${movie.title}*\n💰 Price: *KES ${movie.price_kes}*\n\n` +
    `Reply with your *M-Pesa phone number* (e.g., \`0712345678\`) to get the STK Push prompt:`,
    { parse_mode: "Markdown" }
  );
});

// 5. Text handler: Either phone number for STK Push OR movie search
bot.on("message:text", async (ctx) => {
  const text = ctx.message.text.trim();
  const selectedMovie = pendingSelection.get(ctx.from.id);

  // Check if user entered a Kenyan phone number while a movie is selected
  if (selectedMovie && /^(?:254|\+254|0)?(7\d{8}|1\d{8})$/.test(text)) {
    const phone = text.startsWith("+") ? text.slice(1) : text;
    pendingSelection.delete(ctx.from.id);

    // Create pending order in Supabase first to get an order UUID
    const { data: order, error: orderErr } = await supabase
      .from("orders")
      .insert({
        telegram_user_id: ctx.from.id,
        phone_number: phone,
        movie_id: selectedMovie.id,
        amount_kes: selectedMovie.price_kes,
        status: "pending",
      })
      .select()
      .single();

    if (orderErr || !order) {
      return ctx.reply("❌ Could not create order. Please try again.");
    }

    // Trigger PayHero STK Push
    const auth = Buffer.from(
      `${process.env.PAYHERO_API_USERNAME}:${process.env.PAYHERO_API_PASSWORD}`
    ).toString("base64");

    const callbackUrl = `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL}/api/payment-callback`;

    const res = await fetch("https://backend.payhero.co.ke/api/v2/payments", {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: selectedMovie.price_kes,
        phone_number: phone,
        channel_id: Number(process.env.PAYHERO_CHANNEL_ID),
        provider: "m-pesa",
        external_reference: order.id,
        callback_url: callbackUrl,
      }),
    });

    const payData = await res.json();

    if (!res.ok || !payData.success) {
      await supabase.from("orders").update({ status: "failed" }).eq("id", order.id);
      return ctx.reply("❌ Failed to send M-Pesa prompt. Check your phone number and try again.");
    }

    // Save PayHero CheckoutRequestID on the order
    if (payData.CheckoutRequestID) {
      await supabase
        .from("orders")
        .update({ checkout_request_id: payData.CheckoutRequestID })
        .eq("id", order.id);
    }

    return ctx.reply(
      `📲 *M-Pesa prompt sent to ${phone}!*\n` +
      `Enter your M-Pesa PIN to pay *KES ${selectedMovie.price_kes}*.\n` +
      `Your movie will be delivered here automatically once confirmed.`,
      { parse_mode: "Markdown" }
    );
  }

  // Otherwise, search movies by title
  const { data: results } = await supabase
    .from("movies")
    .select("id, title, type, season, episode, price_kes")
    .ilike("title", `%${text}%`)
    .limit(10);

  if (!results?.length) {
    return ctx.reply(`No movies found matching "${text}". Try another title or send /movies.`);
  }

  const keyboard = new InlineKeyboard();
  for (const m of results) {
    keyboard.text(`${m.title} - KES ${m.price_kes}`, `buy_${m.id}`).row();
  }

  await ctx.reply(`🔍 *Results for "${text}":*`, {
    parse_mode: "Markdown",
    reply_markup: keyboard,
  });
});

export default webhookCallback(bot, "http", {
  secretToken: process.env.WEBHOOK_SECRET,
});
