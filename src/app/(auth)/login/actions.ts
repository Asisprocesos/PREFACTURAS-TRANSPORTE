"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import { createClient } from "@/lib/supabase/server";

// Sin restricción de dominio: la única forma de tener una cuenta es que un
// ADMIN la invite desde Usuarios (no hay auto-registro), así que el control
// de acceso real ya ocurre ahí, no acá. Ver invitarUsuario en
// src/lib/usuarios/actions.ts, incluida la excepción por correo puntual.
const credencialesSchema = z.object({
  email: z.string().email("Ingresa un correo válido."),
  password: z.string().min(1, "Ingresa tu contraseña."),
});

export interface EstadoLogin {
  error?: string;
}

export async function iniciarSesion(_estado: EstadoLogin, formData: FormData): Promise<EstadoLogin> {
  const parsed = credencialesSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
  });

  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Datos inválidos." };
  }

  const supabase = await createClient();
  const { error } = await supabase.auth.signInWithPassword(parsed.data);

  if (error) {
    // Se registra la causa real en los logs de Vercel: antes cualquier fallo
    // (correo sin confirmar, Supabase caído, demasiados intentos) se mostraba
    // como "credenciales incorrectas" y era imposible diagnosticarlo.
    console.error("[login] signInWithPassword falló", {
      code: error.code,
      status: error.status,
      message: error.message,
    });
    return { error: mensajeErrorLogin(error.code, error.status) };
  }

  // Sin esto Next.js reutiliza el layout de (app) que tenía en caché de
  // antes del cambio de sesión, y el sidebar queda sin perfil (menú vacío)
  // hasta que el usuario recarga la página.
  revalidatePath("/", "layout");
  redirect("/dashboard");
}

function mensajeErrorLogin(code: string | undefined, status: number | undefined): string {
  switch (code) {
    case "invalid_credentials":
      return "Correo o contraseña incorrectos.";
    case "email_not_confirmed":
      return "Tu correo todavía no está confirmado. Revisa el enlace de invitación o pide a un administrador que te reenvíe la invitación.";
    case "user_banned":
      return "Tu usuario está deshabilitado. Contacta a un administrador.";
    case "over_request_rate_limit":
    case "over_email_send_rate_limit":
      return "Demasiados intentos. Espera unos minutos y vuelve a intentarlo.";
  }
  if (status === 429) return "Demasiados intentos. Espera unos minutos y vuelve a intentarlo.";
  if (status === undefined || status >= 500) {
    return "No se pudo conectar con el servicio de autenticación. Intenta de nuevo en unos minutos.";
  }
  return "Correo o contraseña incorrectos.";
}
