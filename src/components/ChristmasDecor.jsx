// Décor de l'Édition Spéciale Noël.
//
// Trois calques PUREMENT décoratifs, empilés derrière et devant l'interface :
//   • la neige, en deux nappes de vitesses différentes ;
//   • les particules dorées en suspension ;
//   • le halo d'ambiance et la guirlande lumineuse.
//
// Pourquoi en CSS et non en Canvas : la neige est un motif répété et translaté.
// Le navigateur l'anime alors sur le GPU (transform), sans une seule frame de
// JavaScript. Un Canvas aurait coûté une boucle de rendu par image pour un
// résultat identique — et sur mobile, c'est exactement ce qui fait chauffer
// l'appareil.
//
// Aucun de ces calques ne capte le moindre clic (pointer-events: none) et tous
// sont aria-hidden : un lecteur d'écran ne les voit pas, et l'interface reste
// entièrement utilisable dessous.
//
// Le respect de prefers-reduced-motion est entièrement géré en CSS : quand la
// préférence est active, les animations sont coupées mais le décor reste
// affiché, figé. L'identité visuelle ne dépend donc pas du mouvement.
export default function ChristmasDecor() {
  return (
    <>
      <div className="x-aurora" aria-hidden="true" />
      <div className="x-garland" aria-hidden="true" />
      <div className="x-snow" aria-hidden="true" />
      <div className="x-sparkle" aria-hidden="true" />
    </>
  )
}
