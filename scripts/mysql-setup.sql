-- Prepara MySQL para el bot. Ejecútalo UNA vez como administrador de MySQL:
--   mysql -u root -p < scripts/mysql-setup.sql
-- Antes, cambia CAMBIA_ESTA_CONTRASEÑA por una contraseña larga y aleatoria y ponla en .env (DB_PASSWORD).
-- En MariaDB usa la collation utf8mb4_unicode_ci (utf8mb4_0900_ai_ci solo existe en MySQL 8).

CREATE DATABASE IF NOT EXISTS agendo
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

-- Usuario dedicado que solo puede conectarse desde esta máquina.
CREATE USER IF NOT EXISTS 'agendo'@'localhost' IDENTIFIED BY 'CAMBIA_ESTA_CONTRASEÑA';
CREATE USER IF NOT EXISTS 'agendo'@'127.0.0.1' IDENTIFIED BY 'CAMBIA_ESTA_CONTRASEÑA';

-- Privilegios mínimos y solo sobre su base de datos: datos + crear/alterar tablas para las migraciones.
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES
  ON agendo.* TO 'agendo'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, DROP, REFERENCES
  ON agendo.* TO 'agendo'@'127.0.0.1';

-- Base temporal que usa restore.ps1 -Test para probar las copias sin tocar los datos reales.
GRANT ALL PRIVILEGES ON agendo_restore_test.* TO 'agendo'@'localhost';
GRANT ALL PRIVILEGES ON agendo_restore_test.* TO 'agendo'@'127.0.0.1';

-- Para las copias de seguridad (mysqldump --single-transaction --routines --triggers).
GRANT LOCK TABLES, SHOW VIEW, TRIGGER, EVENT ON agendo.* TO 'agendo'@'localhost';
GRANT LOCK TABLES, SHOW VIEW, TRIGGER, EVENT ON agendo.* TO 'agendo'@'127.0.0.1';

FLUSH PRIVILEGES;

-- Comprueba también que MySQL solo escucha en local. En my.ini (sección [mysqld]):
--   bind-address = 127.0.0.1
--   mysqlx-bind-address = 127.0.0.1
-- y reinicia el servicio MySQL.
