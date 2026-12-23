# Prueba del importador con canciones difíciles

La lista `lista.txt` tiene 28 canciones elegidas para poner a prueba la búsqueda:

- Versiones en vivo y covers: Nirvana (Come as You Are), Johnny Cash (Hurt), Jeff Buckley (Hallelujah), Nirvana (The Man Who Sold the World).
- Títulos muy comunes: Adele (Hello), Rihanna (Stay), Coldplay (Yellow).
- Videos que suelen bloquearse según el país: Rihanna (Umbrella), Taylor Swift (Shake It Off), Michael Jackson (Billie Jean), Eminem (Lose Yourself).
- Canciones largas: Pink Floyd, Led Zeppelin, Queen, Eagles.
- Nombres con tildes y artículos: Joe Arroyo (La Rebelión), Soda Stereo, Bad Bunny (Dákiti).
- El caso de Puerto Candelaria, que antes bajaba un noticiero.
- Una canción inventada, que no debe encontrarse.

Los resultados dependen de tu país y de lo que YouTube muestre ese día: lo que importa es que Atelier no baje una versión equivocada sin avisar.

## Pasos

1. Crea una carpeta vacía para la prueba, por ejemplo `~/Música/prueba-atelier`. No uses tu biblioteca.
2. En Atelier abre Música, pestaña Importar biblioteca. Pega el contenido de `lista.txt` en el cuadro de texto y pulsa Leer.
3. Pulsa "Cambiar opciones" si hace falta y elige la carpeta de la prueba en "Guardar la música en". Deja las listas M3U8 activadas.
4. Pulsa "Buscar y bajar". Mientras avanza, mira:
   - Que aparezca el avance de cada descarga activa.
   - Que las dudosas aparezcan en "Por revisar" con "Más probable" en la primera opción, y que "Escuchar" reproduzca un trozo.
   - Que las bloqueadas prueben otra fuente o queden como fallidas con el motivo, sin trabarse.
5. Pulsa Pausar a mitad. Cierra Atelier mientras todavía baja algo y comprueba que avisa antes de cerrar. Elige "Cerrar de todas formas".
6. Vuelve a abrir Atelier: debe decir cuántas canciones quedaron a medias y cuántas estaban enteras. Pulsa Continuar y comprueba que no vuelve a buscar las que ya bajó.
7. Al final revisa la carpeta: ningún archivo debe tener restos (`.part`, `.webm`) ni sonar cortado.
8. Revisa a oído las de en vivo y los covers: si alguna sonó distinta a la original, anótala (artista, título y qué sonó).
9. Prueba "Reintentar todas las fallidas".
10. Cuando termines, borra la carpeta de la prueba.

## Qué enviar

Anota, para cada canción mal elegida, el nombre de la lista y qué versión se bajó. Con eso se ajusta la puntuación en `library_score` (`src-tauri/src/downloader.rs`).
