"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { createClient } from "@/lib/supabase/server";

export async function cerrarSesionAction() {
  const supabase = await createClient();
  await supabase.auth.signOut();
  // Sin esto Next.js reutiliza el layout de (app) que tenía en caché de
  // antes del cambio de sesión, y el sidebar queda sin perfil (menú vacío)
  // hasta que el usuario recarga la página.
  revalidatePath("/", "layout");
  redirect("/login");
}
