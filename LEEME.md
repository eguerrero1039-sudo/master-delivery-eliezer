# Master Delivery Eliezer — Guía para ponerlo en la nube

Este proyecto es la misma app que probaste aquí en el chat, pero preparada
para vivir en internet con su propio link, usando:

- **Firebase Firestore** (gratis) — la base de datos real en la nube
- **Vercel** (gratis) — el hosting que le da el link público

Sigue estos pasos en orden. No necesitas saber programar, solo copiar y pegar.

## Paso 1 — Crear la base de datos (Firebase)

1. Entra a https://console.firebase.google.com y crea una cuenta / inicia sesión con Google.
2. Clic en **"Crear un proyecto"**, ponle un nombre (ej. "master-delivery-eliezer"), sigue los pasos por defecto.
3. Dentro del proyecto, en la página principal, clic en el ícono `</>` para **agregar una app web**.
4. Ponle un apodo (ej. "web") y clic en **"Registrar app"**. Te va a mostrar un bloque de código con `apiKey`, `authDomain`, etc. — **cópialo**, lo vas a necesitar en el Paso 3.
5. En el menú de la izquierda, ve a **"Firestore Database"** → **"Crear base de datos"** → elige **"Modo producción"** → elige la ubicación más cercana (ej. `us-east1`) → **Habilitar**.
6. Dentro de Firestore, ve a la pestaña **"Reglas"**, borra lo que hay, y pega el contenido del archivo `firestore.rules.txt` que viene con este proyecto. Clic en **"Publicar"**.

## Paso 2 — Subir el código a GitHub

1. Si no tienes cuenta, crea una gratis en https://github.com.
2. Crea un repositorio nuevo (botón verde "New").
3. Sube todos los archivos de esta carpeta a ese repositorio (puedes arrastrar los archivos directamente en la página de GitHub con "uploading an existing file", o usar GitHub Desktop si prefieres interfaz gráfica).

## Paso 3 — Conectar tus datos de Firebase

1. Abre el archivo `src/firebase.js` (puedes editarlo directo en GitHub con el lápiz ✏️).
2. Reemplaza los valores `"TU_..._AQUI"` con los datos reales que copiaste en el Paso 1.4.
3. Guarda los cambios (commit).

## Paso 4 — Publicarlo con Vercel

1. Entra a https://vercel.com y crea una cuenta gratis (puedes usar tu cuenta de GitHub para entrar directo).
2. Clic en **"Add New" → "Project"**.
3. Elige el repositorio que subiste en el Paso 2.
4. Vercel detecta automáticamente que es un proyecto Vite/React — deja todo por defecto y clic en **"Deploy"**.
5. En un par de minutos te da un link tipo `https://master-delivery-eliezer.vercel.app` — ese es el que le muestras a tu cliente.

## Cómo actualizar la app después

Cualquier cambio que quieras hacer (pedirme una nueva función, por ejemplo),
yo te doy el código actualizado; solo tienes que reemplazar el archivo en
GitHub y Vercel lo vuelve a publicar solo, automáticamente.

## Nota importante sobre seguridad

Las reglas de Firestore que incluí (`firestore.rules.txt`) son simples a
propósito, para que puedas arrancar rápido: cualquiera con el link de tu
proyecto de Firebase podría, en teoría, leer o modificar los datos
directamente en la base de datos (no a través de la app, sino accediendo a
Firebase directamente). El PIN que ya tiene la app protege el uso normal
(nadie entra sin usuario y PIN), pero para un negocio real que maneja
dinero, en algún momento conviene reforzar esto con autenticación real de
Firebase. Puedo ayudarte con ese refuerzo cuando quieras — no es urgente
para mostrárselo a un cliente, pero sí antes de usarlo con dinero real de
forma continua.

## Sobre rentarlo a varias empresas

Este proyecto, tal como está, sirve para **una empresa** (tú defines el
`EMPRESA_ID` en `src/App.jsx`). Si quieres rentarlo a distintos negocios,
cada uno necesita su propio `EMPRESA_ID` (o mejor, su propio proyecto
desplegado) para que sus datos nunca se mezclen entre sí. Cuando quieras dar
ese paso, es una conversación aparte — hay que decidir si cada cliente tiene
su propio subdominio, su propia base de datos, y cómo les vas a cobrar. Con
gusto te ayudo a diseñarlo cuando llegues a ese punto.
