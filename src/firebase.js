// Configuración de Firebase.
// 1. Ve a https://console.firebase.google.com y crea un proyecto gratis.
// 2. Dentro del proyecto, agrega una "Web app" (ícono </>).
// 3. Copia los valores que te da Firebase y pégalos abajo, reemplazando los "TU_..._AQUI".
// 4. En el menú izquierdo, ve a "Firestore Database" -> "Crear base de datos" -> modo producción.
// 5. Ve a la pestaña "Reglas" de Firestore y pega las reglas del archivo firestore.rules.txt incluido.

import { initializeApp } from "firebase/app";
import { getFirestore } from "firebase/firestore";

const firebaseConfig = {
  apiKey: "AIzaSyBgInbQKY4M2iQ3Lrzs0ReUgoPL93jbnJ0",
  authDomain: "master-delivery-eliezer.firebaseapp.com",
  projectId: "master-delivery-eliezer",
  storageBucket: "master-delivery-eliezer.firebasestorage.app",
  messagingSenderId: "982651652766",
  appId: "1:982651652766:web:03a3dd834777b259de498f",
};

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app);
