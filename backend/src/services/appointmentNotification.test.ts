import test from 'node:test';
import assert from 'node:assert/strict';

import { sendAppointmentNotification } from './appointmentNotification';

test('sends appointment details to the hospital WhatsApp template through Infobip', async () => {
  const originalFetch = globalThis.fetch;

  const originalEnvironment = {
    apiKey: process.env.INFOBIP_API_KEY,
    baseUrl: process.env.INFOBIP_BASE_URL,
    sender: process.env.INFOBIP_WHATSAPP_SENDER,
    simulation: process.env.WHATSAPP_SIMULATE,
    template: process.env.WHATSAPP_APPOINTMENT_TEMPLATE,
    language: process.env.WHATSAPP_APPOINTMENT_TEMPLATE_LANGUAGE,
  };

  let requestBody: Record<string, any> | undefined;

  process.env.INFOBIP_API_KEY = 'test-api-key';
  process.env.INFOBIP_BASE_URL = 'https://test.api.infobip.com';
  process.env.INFOBIP_WHATSAPP_SENDER = '254136722879';
  process.env.WHATSAPP_APPOINTMENT_TEMPLATE = 'clinic_appointment_alert';
  process.env.WHATSAPP_APPOINTMENT_TEMPLATE_LANGUAGE = 'en_US';
  delete process.env.WHATSAPP_SIMULATE;

  globalThis.fetch = (async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, any>;

    return new Response(JSON.stringify({
      messages: [{ messageId: 'infobip-appointment-test' }],
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const result = await sendAppointmentNotification({
      id: 'appointment-reference',
      doctorName: 'Dr Example',
      specialty: 'Dermatology',
      slotTime: new Date('2026-10-07T08:30:00.000Z'),
      status: 'CONFIRMED',
      patient: {
        fullName: 'Mary Patient',
        phoneNumber: '254712345678',
      },
    });

    assert.equal(result.messageId, 'infobip-appointment-test');

    assert.deepEqual(requestBody, {
      messages: [{
        from: '254136722879',
        to: '254726244040',
        content: {
          templateName: 'clinic_appointment_alert',
          templateData: {
            body: {
              placeholders: [[
                'Hello, I would like to enquire about this appointment:',
                'Patient: Mary Patient',
                'Patient phone: 254712345678',
                'Service: Dermatology',
                'Doctor: Dr Example',
                'Date and time: 7 Oct 2026, 11:30',
                'Status: CONFIRMED',
                'Reference: appointment-reference',
              ].join('\n')],
            },
          },
          language: 'en_US',
        },
      }],
    });
  } finally {
    globalThis.fetch = originalFetch;

    if (originalEnvironment.apiKey === undefined) delete process.env.INFOBIP_API_KEY;
    else process.env.INFOBIP_API_KEY = originalEnvironment.apiKey;

    if (originalEnvironment.baseUrl === undefined) delete process.env.INFOBIP_BASE_URL;
    else process.env.INFOBIP_BASE_URL = originalEnvironment.baseUrl;

    if (originalEnvironment.sender === undefined) delete process.env.INFOBIP_WHATSAPP_SENDER;
    else process.env.INFOBIP_WHATSAPP_SENDER = originalEnvironment.sender;

    if (originalEnvironment.simulation === undefined) delete process.env.WHATSAPP_SIMULATE;
    else process.env.WHATSAPP_SIMULATE = originalEnvironment.simulation;

    if (originalEnvironment.template === undefined) delete process.env.WHATSAPP_APPOINTMENT_TEMPLATE;
    else process.env.WHATSAPP_APPOINTMENT_TEMPLATE = originalEnvironment.template;

    if (originalEnvironment.language === undefined) delete process.env.WHATSAPP_APPOINTMENT_TEMPLATE_LANGUAGE;
    else process.env.WHATSAPP_APPOINTMENT_TEMPLATE_LANGUAGE = originalEnvironment.language;
  }
});
