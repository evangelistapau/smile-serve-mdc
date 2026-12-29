import { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/adminClient";
import { renderSmsTemplate, sendHttpSms } from "@/lib/sms/httpSms";

export async function POST(req: NextRequest) {
    const body = await req.json();

    // If booking details are provided, build the message from the template
    if (body.type === "booking_confirmation") {
        const { patientName, patientPhone, appointmentDate, appointmentTime } = body;

        // Read SMS settings using service role (bypasses RLS)
        const { data: settings, error: settingsError } = await supabaseAdmin
            .from("sms_settings")
            .select("sender_number, confirmed_booking_message")
            .eq("id", 1)
            .single();

        if (settingsError || !settings) {
            console.error("Failed to read SMS settings:", settingsError?.message);
            return Response.json(
                { error: "SMS settings not configured" },
                { status: 500 }
            );
        }

        if (!settings.sender_number) {
            return Response.json(
                { error: "Sender number not configured" },
                { status: 400 }
            );
        }

        const message = renderSmsTemplate(settings.confirmed_booking_message || "", {
            patientName,
            appointmentDate,
            appointmentTime,
        });

        const result = await sendHttpSms({
            phone: patientPhone,
            message,
            from: settings.sender_number,
            logMeta: {
                patientName,
                messageType: "confirmation",
            },
        });

        return Response.json(result.data, { status: result.status });
    }

    // Direct SMS send (phone, message, from provided by caller)
    const { phone, message, from } = body;
    const result = await sendHttpSms({ phone, message, from });
    return Response.json(result.data, { status: result.status });
}
