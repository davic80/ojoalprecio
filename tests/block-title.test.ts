import { describe, it, expect } from 'vitest';
import { isBlockPageTitle } from '../src/scraper/util';

describe('isBlockPageTitle', () => {
  it.each([
    'Robot Check',
    'Amazon CAPTCHA',
    'Amazon.es CAPTCHA',
    'CAPTCHA',
    'Sorry! Something went wrong!',
    '503 - Service Unavailable Error',
    '503 Service Unavailable',
    '  robot check  ',
  ])('flags the block page "%s"', (title) => {
    expect(isBlockPageTitle(title)).toBe(true);
  });

  it.each([
    // Real case (B0DWDMKNK2): "2503 piezas" was read as an HTTP 503 and paused the server 3 times a day.
    'LEGO Fortnite Líder del Equipo Meca 77078 | Set para adultos, figura articulada con espada de juguete y minifigura, regalo gamer, 2503 piezas : Amazon.es: Juguetes y juegos',
    'Hasbro Sorry! Juego de Mesa : Amazon.es: Juguetes y juegos',
    'Sorry : Amazon.es: Libros',
    'Intel Core i5 503 : Amazon.es: Informática',
    'Camiseta "I am not a robot" CAPTCHA : Amazon.es: Moda',
    'Robot Check-up para niños : Amazon.es: Juguetes y juegos',
    '',
  ])('does not flag the product title "%s"', (title) => {
    expect(isBlockPageTitle(title)).toBe(false);
  });
});
