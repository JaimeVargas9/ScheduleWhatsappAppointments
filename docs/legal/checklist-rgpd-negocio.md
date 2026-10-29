# Checklist RGPD por negocio — BORRADOR

> **BORRADOR SIN VALOR LEGAL.** Lista de comprobación orientativa. No sustituye la revisión de un
> profesional ni garantiza el cumplimiento.

Antes de pasar un negocio de modo **test** a **live**:

- [ ] Contrato de encargo (art. 28) firmado con el negocio (`contrato-encargado-tratamiento.md`).
- [ ] El negocio tiene su registro de actividades actualizado (`registro-actividades-tratamiento.md`).
- [ ] Política de privacidad publicada en la web del negocio y revisada por un profesional.
- [ ] URL de la política puesta en el panel (Mi negocio → Privacidad y datos). Sin ella el panel no
      deja activar el modo live.
- [ ] Texto del aviso del primer mensaje revisado (nombre del negocio correcto, sin promesas que no
      se cumplen).
- [ ] Plazos de conservación decididos por el negocio y configurados en el panel.
- [ ] El mensaje de bienvenida dice que es un asistente con IA (si no, el bot lo añade solo).
- [ ] Teléfono del responsable puesto, para que reciba las conversaciones derivadas.
- [ ] El negocio sabe cómo pedirte una exportación o un borrado de datos de un cliente y en qué
      plazo (un mes como máximo según el RGPD).
- [ ] Usuarios del panel: uno por persona, rol "negocio" para el personal del negocio.
- [ ] Calendar y hoja de Google compartidos solo con la cuenta de servicio y con quien deba verlos.

Periódicamente:

- [ ] Las copias de seguridad se hacen (aviso si fallan) y se ha probado una restauración este mes
      (`restore.ps1 -Test`).
- [ ] No hay cambios atascados sin pasar a Google (agenda → contador; "Resincronizar").
- [ ] Revisión de usuarios del panel y del registro de auditoría.
- [ ] Revisión de subencargados y de las condiciones de Google y WhatsApp.

Ante una brecha de seguridad (pérdida del equipo, acceso indebido…):

- [ ] Avisar al negocio sin demora (plazo del contrato).
- [ ] El negocio valora notificar a la AEPD en 72 horas y, si hay alto riesgo, a los afectados.
- [ ] Cambiar contraseñas (panel, MySQL, cuenta de Google) y volver a vincular WhatsApp.
