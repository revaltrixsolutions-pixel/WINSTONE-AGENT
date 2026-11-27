import test from 'node:test';
import assert from 'node:assert/strict';

import { sendWhatsAppMessage } from './whatsappService';

function configureInfobipTest() {
  const original = {
    apiKey: process.env.INFOBIP_API_KEY,
    baseUrl: process.env.INFOBIP_BASE_URL,
    sender: process.env.INFOBIP_WHATSAPP_SENDER,
    simulation: process.env.WHATSAPP_SIMULATE,
  };

  process.env.INFOBIP_API_KEY = 'test-api-key';
  process.env.INFOBIP_BASE_URL = 'https://test.api.infobip.com';
  process.env.INFOBIP_WHATSAPP_SENDER = '254136722879';
  delete process.env.WHATSAPP_SIMULATE;

  return () => {
    if (original.apiKey === undefined) delete process.env.INFOBIP_API_KEY;
    else process.env.INFOBIP_API_KEY = original.apiKey;

    if (original.baseUrl === undefined) delete process.env.INFOBIP_BASE_URL;
    else process.env.INFOBIP_BASE_URL = original.baseUrl;

    if (original.sender === undefined) delete process.env.INFOBIP_WHATSAPP_SENDER;
    else process.env.INFOBIP_WHATSAPP_SENDER = original.sender;

    if (original.simulation === undefined) delete process.env.WHATSAPP_SIMULATE;
    else process.env.WHATSAPP_SIMULATE = original.simulation;
  };
}

test('sends WhatsApp template messages with body parameters through Infobip', async () => {
  const originalFetch = globalThis.fetch;
  const restoreEnvironment = configureInfobipTest();
  let requestBody: Record<string, any> | undefined;
  let requestUrl = '';
  let requestHeaders: Headers | undefined;

  globalThis.fetch = (async (input, init) => {
    requestUrl = String(input);
    requestHeaders = new Headers(init?.headers);
    requestBody = JSON.parse(String(init?.body)) as Record<string, any>;

    return new Response(JSON.stringify({
      messages: [{ messageId: 'infobip-template-test' }],
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const result = await sendWhatsAppMessage({
      recipientPhone: '254708130100',
      template: {
        name: 'appointment_notification',
        languageCode: 'en',
        bodyParameters: ['Appointment details'],
      },
    });

    assert.equal(result.messageId, 'infobip-template-test');
    assert.equal(result.recipientPhone, '254708130100');

    assert.equal(
      requestUrl,
      'https://test.api.infobip.com/whatsapp/1/message/template',
    );
    assert.equal(requestHeaders?.get('Authorization'), 'App test-api-key');

    assert.deepEqual(requestBody, {
      messages: [{
        from: '254136722879',
        to: '254708130100',
        content: {
          templateName: 'appointment_notification',
          templateData: {
            body: { placeholders: ['Appointment details'] },
          },
          language: 'en',
        },
      }],
    });
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnvironment();
  }
});

test('sends a single interactive appointment list through Infobip', async () => {
  const originalFetch = globalThis.fetch;
  const restoreEnvironment = configureInfobipTest();
  let requestBody: Record<string, any> | undefined;
  let requestUrl = '';

  globalThis.fetch = (async (input, init) => {
    requestUrl = String(input);
    requestBody = JSON.parse(String(init?.body)) as Record<string, any>;

    return new Response(JSON.stringify({
      messages: [{ messageId: 'infobip-interactive-test' }],
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const result = await sendWhatsAppMessage({
      recipientPhone: '254712345678',
      interactive: {
        type: 'list',
        body: { text: 'Choose an appointment service.' },
        action: {
          button: 'Choose a service',
          sections: [{
            title: 'Services',
            rows: [{
              id: 'service_dermatologist',
              title: 'Dermatologist',
            }],
          }],
        },
      },
    });

    assert.equal(result.messageId, 'infobip-interactive-test');

    assert.equal(
      requestUrl,
      'https://test.api.infobip.com/whatsapp/1/message/interactive/list',
    );

    assert.deepEqual(requestBody, {
      from: '254136722879',
      to: '254712345678',
      content: {
        body: { text: 'Choose an appointment service.' },
        action: {
          title: 'Choose a service',
          sections: [{
            title: 'Services',
            rows: [{
              id: 'service_dermatologist',
              title: 'Dermatologist',
            }],
          }],
        },
      },
    });
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnvironment();
  }
});
