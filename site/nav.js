document.addEventListener('click', function (e) {
  var nav = document.querySelector('.nav');
  if (!nav) return;
  var burger = e.target.closest('.burger');
  if (burger) {
    var open = nav.classList.toggle('menu-open');
    burger.setAttribute('aria-expanded', open ? 'true' : 'false');
    return;
  }
  if (nav.classList.contains('menu-open') && (!e.target.closest('.nav .bar') || e.target.closest('.links a'))) {
    nav.classList.remove('menu-open');
  }
});
