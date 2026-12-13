'use strict';

// Catalog helpers that need no saved data: filtering, sorting and colour matching for
// "find similar" photo search.

function productMatches(p, url) {
  const term = (url.searchParams.get('search') || '').trim().toLowerCase();
  const category = (url.searchParams.get('category') || '').toLowerCase();
  const origin = (url.searchParams.get('origin') || '').toLowerCase();
  const brand = (url.searchParams.get('brand') || '').toLowerCase();
  const globalOnly = url.searchParams.get('global') === 'true';
  const filter = url.searchParams.get('filter') || 'all';

  if (term && !`${p.name} ${p.tag} ${p.brand} ${p.origin}`.toLowerCase().includes(term)) return false;
  if (category && p.tag.toLowerCase() !== category) return false;
  if (origin && p.origin.toLowerCase() !== origin) return false;
  if (brand && p.brand.toLowerCase() !== brand) return false;
  if (globalOnly && !p.global) return false;
  if (filter === 'low' && p.price >= 50) return false;
  if (filter === 'mid' && (p.price < 50 || p.price >= 100)) return false;
  if (filter === 'new' && !p.new) return false;
  return true;
}

function sortProducts(products, sort) {
  const copy = [...products];
  if (sort === 'price_asc') return copy.sort((a, b) => a.price - b.price);
  if (sort === 'price_desc') return copy.sort((a, b) => b.price - a.price);
  if (sort === 'newest') return copy.sort((a, b) => Number(b.new) - Number(a.new));
  return copy;
}

function hexToRgb(hex) {
  const value = String(hex).replace('#', '');
  return [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16) || 0);
}

function colorDistance(a, b) {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  const dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
  return Math.sqrt(0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db);
}

function matchScore(imagePalette, category, product) {
  const palette = imagePalette?.length ? imagePalette : ['#cccccc'];
  const distances = palette.map((color) => Math.min(...(product.colors || ['#cccccc']).map((pc) => colorDistance(color, pc))));
  const average = distances.reduce((sum, d) => sum + d, 0) / distances.length;
  let score = Math.max(5, Math.round(100 - average / 2.2));
  if (category && product.tag.toLowerCase() === category.toLowerCase()) score += 8;
  return Math.min(99, score);
}

module.exports = { productMatches, sortProducts, colorDistance, matchScore };
