# Consumo de los temas

La etiqueta «Ligero» o «Consume más» del selector sale de esta medición.

## Cómo se midió

CPU de la app y sus procesos de WebKit en reposo, 6 segundos por caso, ventana de 1280x800, tope de 30 fotogramas, en una sesión de prueba **sin aceleración gráfica** (llvmpipe, procesador de 16 hilos): lo que normalmente haría la tarjeta gráfica cuenta aquí como CPU. Los porcentajes son de un núcleo (100 % = un núcleo entero).

Son cifras del peor caso, para comparar temas entre sí. Con una tarjeta gráfica serán bastante menores; no se han medido con una.

Se marca «Consume más» lo que pasa del 10 % de un núcleo. Los demás temas sin CRT son como los tres de referencia: no dibujan nada en reposo.

| Tema | En una herramienta | En el inicio CRT | Etiqueta |
|---|---|---|---|
| Atelier Oscuro | 0.7 % | - | Ligero |
| Atelier Claro | 0.2 % | - | Ligero |
| Nord | 0.2 % | - | Ligero |
| Ámbar de fábrica | 139.6 % | 180.3 % | Consume más |
| Monitor ámbar | 138.6 % | 173.6 % | Consume más |
| Fósforo verde | 142.8 % | 216.2 % | Consume más |
| Televisor en color | 151.8 % | 225.7 % | Consume más |
| Televisor gastado | 151.0 % | 222.1 % | Consume más |
| Persistencia larga | 130.5 % | 217.5 % | Consume más |
| LCD limpio | 0.7 % | 2.7 % | Ligero |
| Verde monocromo | 139.7 % | 214.6 % | Consume más |
| Azul profundo | 143.3 % | 203.7 % | Consume más |
| Ordenador de 8 bits | 135.0 % | 194.8 % | Consume más |
| Ordenador de 1977 | 130.0 % | 194.8 % | Consume más |
| Verde doméstico | 127.2 % | 195.0 % | Consume más |
| Azul de salón | 136.8 % | 213.2 % | Consume más |
| VGA de 8x16 | 136.0 % | 195.0 % | Consume más |
| Terminal de oficina | 0.7 % | 2.2 % | Ligero |
| Neón cian | 135.2 % | 201.0 % | Consume más |
| Terminal fantasma | 129.2 % | 200.8 % | Consume más |
| Plasma | 139.2 % | 203.0 % | Consume más |
| Sobrio | 124.0 % | 199.8 % | Consume más |
| Tinta electrónica | 0.2 % | 2.5 % | Ligero |

## Ajuste posterior

Después de la medición, la capa se separó en una parte fija y otra animada a media resolución, y el inicio pasó a dibujarse a tres cuartos. En dos temas vueltos a medir: Ámbar de fábrica, 139,6 a 120,8 % en herramientas (inicio sin cambio, 180 %); Televisor gastado, 151,0 a 145,7 % y 222,1 a 189,0 %. Las etiquetas no cambian.

El coste está sobre todo en componer una ventana entera varias veces por segundo. Para gastar menos: bajar a 15 fotogramas en Configuración > Temas, o apagar los efectos (quedan colores y letra).

Se repite con `consumo-temas.py` (documentación de pruebas).

Con la ventana oculta en la bandeja no se dibuja ningún fotograma. Con movimiento reducido la pantalla queda quieta, y con los efectos apagados (lo normal en modo ligero) no hay capa.
