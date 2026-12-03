# Documentos legales (borradores)

> **BORRADORES SIN VALOR LEGAL.** Estos textos son una ayuda para empezar. No son asesoramiento
> jurídico ni garantizan el cumplimiento del RGPD, la LOPDGDD ni el Reglamento de IA. Antes de
> usarlos, **un profesional (abogado o DPO) debe revisarlos y adaptarlos** a cada caso.

Reparto de papeles habitual con este bot:

- **Responsable del tratamiento:** cada negocio que atiende a sus clientes con el bot.
- **Encargado del tratamiento:** quien instala y mantiene el bot para ese negocio (tú).
- **Subencargados:** los proveedores que tocan datos por cuenta del negocio: Google (Calendar y
  Sheets), Meta/WhatsApp (canal de mensajería), proveedor de alertas (Telegram o ntfy, que solo
  reciben avisos técnicos sin datos de clientes) y quien aloje el equipo o las copias, si lo hay.
  Ollama (el modelo de IA) corre en el propio equipo: los mensajes no salen a un tercero para eso.

| Documento                                                                  | Para qué                                       |
| -------------------------------------------------------------------------- | ---------------------------------------------- |
| [contrato-encargado-tratamiento.md](contrato-encargado-tratamiento.md)     | Contrato art. 28 RGPD entre tú y cada negocio  |
| [registro-actividades-tratamiento.md](registro-actividades-tratamiento.md) | Registro art. 30 (del negocio y el tuyo)       |
| [politica-privacidad-cliente.md](politica-privacidad-cliente.md)           | Política que el negocio publica y enlaza       |
| [checklist-rgpd-negocio.md](checklist-rgpd-negocio.md)                     | Lo que hay que revisar antes de pasar a "live" |

Lo que el bot ya hace (técnicamente) y estos documentos describen:

- Aviso de IA y aviso de privacidad con enlace en el primer mensaje a cada cliente, con la fecha
  en que se informó (`conversations.privacy_informed_at`).
- Plazos de conservación por negocio y purga diaria (conversaciones, citas, datos técnicos).
- Exportación de los datos de un cliente en JSON (acceso y portabilidad) y borrado seguro, que
  anonimiza también Google Calendar y Sheets con reintentos.
- Registro de auditoría de borrados, exportaciones y gestión de usuarios (`audit_log`).
- Cifrado de las copias de seguridad, control de acceso por usuario y negocio, y guía de bastionado
  del equipo (`docs/SEGURIDAD-WINDOWS.md`).
