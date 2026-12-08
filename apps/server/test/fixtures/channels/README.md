Recorded payloads for the channel adapters, in each provider's documented format (numbers and ids are fictitious):

- `whatsapp-*.json`: WhatsApp Cloud API webhook payloads, as in Meta's
  [payload examples](https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/payload-examples)
  (text, image, interactive button reply, reaction, status update).
- `telegram-*.json`: Telegram Bot API `Update` objects, with the fields of
  [Update](https://core.telegram.org/bots/api#update), [Message](https://core.telegram.org/bots/api#message) and
  [CallbackQuery](https://core.telegram.org/bots/api#callbackquery).

Tests replace the times with the current time where the reply window matters.
