// =============================================================================
//  CONFIGURACIÓN DEL CONCURSO
//  Rellenad estas dos líneas con los datos de vuestro proyecto de Supabase
//  (ver docs/QUIZ.md). Las dos son públicas por diseño: la seguridad está en
//  el servidor (supabase/quiz.sql), no en esconder estas claves.
// =============================================================================
export const config = {
  // Supabase → Project Settings → Data API → Project URL (https://xxxx.supabase.co)
  supabaseUrl: '',
  // Supabase → Project Settings → API Keys → «Publishable key» (sb_publishable_…)
  // o, en proyectos antiguos, la «anon public» key.
  supabaseKey: '',

  // Dirección pública del concurso: la que lleva el código QR.
  publicUrl: 'https://ismasa.github.io/boda/quiz/',

  // Cada cuánto preguntan los móviles por el estado del juego (milisegundos).
  pollMs: 1500,
};
