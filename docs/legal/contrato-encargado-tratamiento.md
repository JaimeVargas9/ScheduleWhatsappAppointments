# Contrato de encargo del tratamiento (art. 28 RGPD) — BORRADOR

> **BORRADOR SIN VALOR LEGAL. Debe revisarlo y adaptarlo un profesional del derecho antes de
> firmarlo.** Los textos entre [corchetes] hay que completarlos.

**Reunidos**

De una parte, [NOMBRE DEL NEGOCIO], con NIF [ ], domicilio en [ ], en adelante **el Responsable**.

De otra, [TU NOMBRE O EMPRESA], con NIF [ ], domicilio en [ ], en adelante **el Encargado**.

## 1. Objeto

El Encargado presta al Responsable el servicio de asistente de citas por WhatsApp ("el
Servicio"): recibir y contestar mensajes de los clientes del Responsable con un modelo de
inteligencia artificial ejecutado en un equipo controlado por el Encargado, gestionar sus citas y
reflejarlas en el Google Calendar y la hoja de Google del Responsable.

## 2. Datos y personas afectadas

- **Personas:** clientes y potenciales clientes del Responsable que le escriben por WhatsApp.
- **Datos:** número de teléfono, nombre, contenido de los mensajes, citas (servicio, fecha, hora,
  modalidad, notas). No se buscan categorías especiales de datos; si un cliente las escribe por
  iniciativa propia, se tratan con las mismas medidas y se borran según la cláusula 8.
- **Operaciones:** recogida, registro, consulta, uso para gestionar citas, comunicación a los
  subencargados de la cláusula 6, conservación y supresión.

## 3. Duración

Mientras se preste el Servicio. Al terminar se aplica la cláusula 10.

## 4. Obligaciones del Encargado

1. Tratar los datos solo siguiendo las instrucciones documentadas del Responsable (este contrato y
   la configuración del negocio en el panel), y avisarle si una instrucción le parece contraria a la ley.
2. Garantizar la confidencialidad de las personas autorizadas a tratar los datos.
3. Aplicar las medidas de seguridad del Anexo I.
4. Ayudar al Responsable a atender los derechos de los interesados (cláusula 7).
5. Ayudar al Responsable con la seguridad, la notificación de brechas y, si procede, la
   evaluación de impacto.
6. Notificar al Responsable cualquier brecha de seguridad sin dilación indebida y en un máximo de
   [24/48] horas desde que tenga conocimiento, con la información del art. 33.3 RGPD disponible.
7. Poner a disposición del Responsable la información necesaria para demostrar el cumplimiento y
   permitir auditorías razonables, con preaviso de [30] días.
8. Llevar el registro de actividades de tratamiento como encargado (art. 30.2).

## 5. Obligaciones del Responsable

Facilitar la información que debe darse a los clientes (política de privacidad enlazada en el
panel), configurar los plazos de conservación, decidir sobre las solicitudes de los interesados y
cumplir sus propias obligaciones como responsable.

## 6. Subencargados

El Responsable autoriza a:

| Subencargado            | Servicio                              | Ubicación / garantías                         |
| ----------------------- | ------------------------------------- | --------------------------------------------- |
| Google (Google Cloud)   | Calendar y Sheets del Responsable     | [Revisar: cláusulas contractuales tipo / DPF] |
| WhatsApp / Meta         | Canal de mensajería                   | [Revisar: condiciones de WhatsApp]            |
| [Proveedor de alertas]  | Avisos técnicos sin datos de clientes | [ ]                                           |
| [Almacenamiento copias] | Copias cifradas                       | [ ]                                           |

El Encargado informará al Responsable de cualquier cambio con [30] días de antelación para que pueda
oponerse.

> Nota para quien revise: el bot se conecta a WhatsApp con una librería no oficial (Baileys) sobre una
> cuenta de WhatsApp normal o Business. Valorar sus implicaciones contractuales y de riesgo.

## 7. Derechos de los interesados

Si un cliente ejerce sus derechos ante el Encargado, este lo trasladará al Responsable en
[5] días hábiles. El panel permite exportar los datos de un cliente (acceso y portabilidad) y
borrarlos (supresión), incluidos los reflejados en Google Calendar y Sheets.

## 8. Conservación

Los datos se conservan durante los plazos configurados por el Responsable en el panel (por defecto,
conversaciones 12 meses desde la última actividad del cliente y citas 24 meses; datos técnicos
30 días) y después se suprimen o anonimizan automáticamente.

## 9. Transferencias internacionales

[Revisar con el asesor: Google y Meta pueden tratar datos fuera del EEE.]

## 10. Fin del encargo

Al terminar, el Encargado, a elección del Responsable, le devolverá los datos (exportación JSON del
panel) y después los suprimirá de sus sistemas mediante la función "Dar de baja el negocio" y la
rotación de las copias de seguridad (máximo [12] meses), salvo obligación legal de conservarlos.

## Anexo I — Medidas de seguridad

- Base de datos MySQL accesible solo desde el propio equipo, con usuario de privilegios mínimos.
- Cifrado del disco del equipo [BitLocker / cifrado del dispositivo: indicar el aplicado].
- Copias de seguridad diarias cifradas (AES-256-GCM) fuera del equipo y probadas periódicamente.
- Panel con usuarios individuales, contraseñas con scrypt, sesiones que caducan, bloqueo tras
  intentos fallidos y acceso de cada negocio solo a sus datos.
- Registro de auditoría de exportaciones y borrados; logs técnicos sin mensajes ni teléfonos completos.
- Actualizaciones de software y alertas automáticas de fallos.

Firmado en [ciudad], a [fecha].

El Responsable &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; El Encargado
