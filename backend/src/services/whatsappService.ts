export interface SendMessageOptions {
  recipientPhone: string;
  messageText?: string;
  interactive?: WhatsAppInteractiveMessage;
  template?: WhatsAppTemplateMessage;
}

export interface WhatsAppTemplateMessage {
  name: string;
  languageCode: string;
  bodyParameters: string[];
}

export type WhatsAppInteractiveMessage =
  | {
      type: 'list';
      body: { text: string };
      action: {
        button: string;
        sections: Array<{
          title: string;
          rows: Array<{ id: string; title: string; description?: string }>;
        }>;
      };
    }
  | {
      type: 'button';
      body: { text: string };
      action: {
        buttons: Array<{
          type: 'reply';
          reply: { id: string; title: string };
        }>;
      };
    };

export interface SentWhatsAppMessage {
  recipientPhone: string;
  messageId: string;
  whatsappId?: string;
  simulated: boolean;
}

interface InfobipApiResponse {
  messageId?: string;
  to?: string;
  messages?: Array<{
    messageId?: string;
    status?: { name?: string };
  }>;
  requestError?: {
    serviceException?: {
      messageId?: string;
      text?: string;
    };
  };
}

export class WhatsAppApiError extends Error {
  public readonly status: number;
  public readonly recipientPhone: string;
  public readonly metaCode?: number;
  public readonly metaType?: string;
  public readonly metaDetails?: string;
  public readonly fbTraceId?: string;

  constructor({
    message,
    status,
    recipientPhone,
  }: {
    message: string;
    status: number;
    recipientPhone: string;
  }) {
    super(message);
    this.name = 'WhatsAppApiError';
    this.status = status;
    this.recipientPhone = recipientPhone;
  }
}

const REQUEST_TIMEOUT_MS = Number(
  process.env.WHATSAPP_REQUEST_TIMEOUT_MS || 15_000,
);

const MAX_TEXT_MESSAGE_LENGTH = 4_096;

function normalizeWhatsAppPhone(phone: string): string {
  const normalized = phone.replace(/\D/g, '');

  if (normalized.length < 7 || normalized.length > 15) {
    throw new Error(
      '[Infobip WhatsApp Error]: Invalid international phone number.',
    );
  }

  return normalized;
}

function getWhatsAppConfig(): {
  apiKey: string;
  baseUrl: string;
  sender: string;
} {
  const apiKey = process.env.INFOBIP_API_KEY?.trim();
  const baseUrl = process.env.INFOBIP_BASE_URL?.trim().replace(/\/+$/, '');
  const sender = process.env.INFOBIP_WHATSAPP_SENDER?.trim();

  if (!apiKey || !baseUrl || !sender) {
    throw new Error(
      '[Infobip Configuration Error]: INFOBIP_API_KEY, INFOBIP_BASE_URL and INFOBIP_WHATSAPP_SENDER must be configured.',
    );
  }

  return { apiKey, baseUrl, sender };
}

function isSimulationEnabled(): boolean {
  return process.env.WHATSAPP_SIMULATE === 'true';
}

async function parseApiResponse(
  response: Response,
): Promise<InfobipApiResponse> {
  const rawBody = await response.text();

  if (!rawBody) return {};

  try {
    return JSON.parse(rawBody) as InfobipApiResponse;
  } catch {
    throw new Error(
      `[Infobip WhatsApp Error]: Non-JSON response (${response.status}): ${rawBody.slice(0, 300)}`,
    );
  }
}

export async function sendWhatsAppMessage({
  recipientPhone,
  messageText,
  interactive,
  template,
}: SendMessageOptions): Promise<SentWhatsAppMessage> {
  if (!recipientPhone?.trim()) {
    throw new Error('[Infobip WhatsApp Error]: recipientPhone is required.');
  }

  if (!messageText?.trim() && !interactive && !template) {
    throw new Error('[Infobip WhatsApp Error]: Message content is required.');
  }

  if (
    [interactive, template].filter(Boolean).length > 1 ||
    (messageText?.trim() && (interactive || template))
  ) {
    throw new Error(
      '[Infobip WhatsApp Error]: Provide exactly one message content type.',
    );
  }

  if (template && (!template.name.trim() || !template.languageCode.trim())) {
    throw new Error('[Infobip WhatsApp Error]: Template name and language are required.');
  }

  if (messageText && messageText.length > MAX_TEXT_MESSAGE_LENGTH) {
    throw new Error(
      `[Infobip WhatsApp Error]: Message exceeds ${MAX_TEXT_MESSAGE_LENGTH} characters.`,
    );
  }

  const cleanPhone = normalizeWhatsAppPhone(recipientPhone);

  if (isSimulationEnabled()) {
    const messageId = `simulated_${Date.now()}`;

    console.warn('[Infobip WhatsApp SIMULATION: not sent]', {
      recipientPhone: cleanPhone,
      messageId,
    });

    return {
      recipientPhone: cleanPhone,
      messageId,
      simulated: true,
    };
  }

  const { apiKey, baseUrl, sender } = getWhatsAppConfig();

  let endpoint: string;
  let payload: Record<string, unknown>;

  if (template) {
    endpoint = '/whatsapp/1/message/template';

    payload = {
      messages: [{
        from: sender,
        to: cleanPhone,
        content: {
          templateName: template.name,
          templateData: {
            body: {
              placeholders: template.bodyParameters,
            },
          },
          language: template.languageCode,
        },
      }],
    };
  } else if (interactive?.type === 'list') {
    endpoint = '/whatsapp/1/message/interactive/list';

    payload = {
      from: sender,
      to: cleanPhone,
      content: {
        body: {
          text: interactive.body.text,
        },
        action: {
          title: interactive.action.button,
          sections: interactive.action.sections,
        },
      },
    };
  } else if (interactive?.type === 'button') {
    endpoint = '/whatsapp/1/message/interactive/buttons';

    payload = {
      from: sender,
      to: cleanPhone,
      content: {
        body: {
          text: interactive.body.text,
        },
        action: {
          buttons: interactive.action.buttons.map((button) => ({
            type: 'REPLY',
            id: button.reply.id,
            title: button.reply.title,
          })),
        },
      },
    };
  } else {
    endpoint = '/whatsapp/1/message/text';

    payload = {
      from: sender,
      to: cleanPhone,
      content: {
        text: messageText,
      },
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `App ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const data = await parseApiResponse(response);

    if (!response.ok) {
      const errorText =
        data.requestError?.serviceException?.text ||
        `Infobip request failed with HTTP ${response.status}.`;

      console.error('[Infobip WhatsApp Send Failed]', {
        recipientPhone: cleanPhone,
        status: response.status,
        error: errorText,
      });

      throw new WhatsAppApiError({
        message: errorText,
        status: response.status,
        recipientPhone: cleanPhone,
      });
    }

    const messageId =
      data.messageId ||
      data.messages?.[0]?.messageId;

    if (!messageId) {
      throw new WhatsAppApiError({
        message: 'Infobip accepted the request but returned no message ID.',
        status: response.status,
        recipientPhone: cleanPhone,
      });
    }

    console.info('[Infobip WhatsApp Message Accepted]', {
      recipientPhone: cleanPhone,
      messageId,
      endpoint,
    });

    return {
      recipientPhone: cleanPhone,
      messageId,
      simulated: false,
    };
  } catch (error) {
    if (error instanceof WhatsAppApiError) throw error;

    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(
        `[Infobip WhatsApp Error]: Request timed out after ${REQUEST_TIMEOUT_MS}ms.`,
      );
    }

    console.error('[Infobip WhatsApp Exception]', {
      recipientPhone: cleanPhone,
      error: error instanceof Error ? error.message : error,
    });

    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export function splitWhatsAppMessage(
  messageText: string,
  maxLength = MAX_TEXT_MESSAGE_LENGTH,
): string[] {
  const text = messageText.trim();

  if (!text) return [];
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLength) {
    let splitAt = remaining.lastIndexOf('\n', maxLength);

    if (splitAt < Math.floor(maxLength * 0.6)) {
      splitAt = remaining.lastIndexOf(' ', maxLength);
    }

    if (splitAt < Math.floor(maxLength * 0.6)) {
      splitAt = maxLength;
    }

    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }

  if (remaining) chunks.push(remaining);

  return chunks;
}

export async function sendWhatsAppText(
  recipientPhone: string,
  messageText: string,
): Promise<SentWhatsAppMessage[]> {
  const chunks = splitWhatsAppMessage(messageText);

  if (!chunks.length) {
    throw new Error('[Infobip WhatsApp Error]: Cannot send an empty message.');
  }

  const results: SentWhatsAppMessage[] = [];

  for (const chunk of chunks) {
    results.push(
      await sendWhatsAppMessage({
        recipientPhone,
        messageText: chunk,
      }),
    );
  }

  return results;
}
