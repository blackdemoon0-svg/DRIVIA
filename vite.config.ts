import path from "path";
import { fileURLToPath } from "url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// https://vite.dev/config/
// PAS de vite-plugin-singlefile ici, et c'est volontaire.
//
// Ce greffon inlinait TOUT le JavaScript dans index.html : le fichier pesait
// 3 Mo, dont 2,93 Mo de script sur une seule ligne. Le navigateur devait donc
// télécharger et analyser ces 3 Mo AVANT de pouvoir peindre quoi que ce soit —
// y compris l'écran de chargement, qui se trouvait derrière. Résultat : une page
// blanche qui paraît bloquée, sans le moindre message, pendant que le thread
// principal parse le bundle.
//
// Sans ce greffon, Vite découpe le code en fichiers séparés et les charge en
// parallèle. Le HTML redevient quelques kilo-octets : l'écran de chargement
// s'affiche immédiatement, puis le JavaScript arrive par morceaux.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  build: {
    // Le code applicatif et les bibliothèques tierces changent à des rythmes
    // différents : les séparer permet au navigateur de garder les secondes en
    // cache quand seul le code applicatif change.
    rollupOptions: {
      output: {
        manualChunks: {
          react: ["react", "react-dom"],
        },
      },
    },
    // Les cartes sources de production ne sont pas servies ; on évite de les
    // générer pour ne pas alourdir le déploiement.
    sourcemap: false,
  },
  // Le serveur de développement est consulté à travers le proxy d'aperçu
  // (domaine *.e2b.app). Vite refuse par défaut les hôtes inconnus avec un 403,
  // ce qui empêcherait l'aperçu de s'afficher. Réglage de développement
  // uniquement : le build de production n'est pas concerné.
  server: {
    host: "0.0.0.0",
    allowedHosts: true,
  },
});
